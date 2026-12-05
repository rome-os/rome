import SwiftUI

/// A card Chat shows to connect a service: its mark, its name, and one button
/// that connects it on this phone, as the web dashboard's connect card does.
struct ConnectCardView: View {
    let part: MessagePart.ConnectCardPart
    let phase: ConnectPhase
    let onConnect: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.openInstancePage) private var openInstancePage

    /// Rome Cloud cannot connect it from here: say why, and point to Settings on the web.
    private var unavailable: String? {
        guard case .romeOAuth(let url, let available, let reason) = part.connect,
              !available || (url ?? "").isEmpty
        else { return nil }
        return reason ?? String(localized: "Cannot be connected here")
    }

    var body: some View {
        HStack(spacing: 12) {
            ConnectorMark(icon: part.icon, urls: part.iconURLs, label: part.label, size: CardScale.connectMark)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: part.label)
                    .romeFont(CardScale.title, .medium)
                    .foregroundStyle(Palette.fg)
                    .lineLimit(1)
                if let line = subline {
                    Text(verbatim: line.text)
                        .romeFont(CardScale.caption)
                        .foregroundStyle(line.error ? Palette.destructive : Palette.sub)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 8)
            trailing
        }
        .cardPadding()
        .background(Palette.elevated, in: RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous))
        .hairline(radius: Metrics.cardRadius)
        .padding(.top, 4)
        .accessibilityElement(children: .combine)
    }

    private var subline: (text: String, error: Bool)? {
        if let unavailable { return (unavailable, false) }
        switch phase {
        case .connected(let account?): return (account, false)
        case .failed(let reason): return (reason ?? String(localized: "Not connected yet"), true)
        default: return nil
        }
    }

    @ViewBuilder
    private var trailing: some View {
        switch phase {
        case .connected:
            Label("Connected", systemImage: "checkmark")
                .romeFont(CardScale.body)
                .foregroundStyle(Palette.sub)
        case .connecting:
            HStack(spacing: 8) {
                Spinner(size: 14, color: Palette.sub)
                Text("Connecting…")
                    .romeFont(CardScale.body)
                    .foregroundStyle(Palette.sub)
            }
        case .idle, .failed:
            if unavailable != nil {
                Button("Settings") { openSettings() }
                    .romeFont(CardScale.body, .medium)
                    .foregroundStyle(Palette.primaryText)
                    .buttonStyle(PressScaleStyle())
            } else {
                Button(action: onConnect) {
                    Text(phase == .idle ? "Connect" : "Try again")
                        .romeFont(CardScale.actionFont, .medium)
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .frame(minHeight: CardScale.actionHeight)
                        .background(Palette.primary, in: Capsule())
                }
                .buttonStyle(PressScaleStyle())
            }
        }
    }

    private func openSettings() {
        guard let web = model.webURL else { return }
        openInstancePage(InstancePages.connections(origin: web))
    }
}

/// Where a service's mark is, as the instance gives it: a PNG for light mode,
/// and one for dark mode where it differs. A nil `light` means the instance
/// has no mark for the service.
struct ConnectorIconURLs: Hashable, Sendable {
    var light: String?
    var dark: String?

    init(light: String?, dark: String? = nil) {
        self.light = light
        self.dark = dark
    }

    /// From a connector entry or a connect card; nil when it has no
    /// `iconUrl` at all, as from an instance that predates it.
    init?(json value: JSONValue?) {
        guard let url = value?["iconUrl"] else { return nil }
        light = url.string
        dark = value?["iconDarkUrl"]?.string
    }

    /// The file for a color scheme.
    func url(for scheme: ColorScheme) -> String? {
        scheme == .dark ? (dark ?? light) : light
    }
}

/// A service's mark. From an instance that gives the mark's files, the PNG
/// for the color scheme, kept on disk by its URL, which changes when the file
/// does; until it is in, a blank tile, and the label's initial when it has
/// none or it fails. From an older instance, which gives only the mark's id
/// (`brand:<kind>` or `glyph:<id>`), the marks this build ships, drawn as
/// the web's `ConnectorIcon` draws them.
struct ConnectorMark: View {
    let icon: String?
    var urls: ConnectorIconURLs? = nil
    let label: String
    var size: CGFloat = 36

    @Environment(\.colorScheme) private var scheme
    @Environment(\.displayScale) private var displayScale
    @Environment(AppModel.self) private var model: AppModel?
    /// The mark drawn for this view, with the key it was drawn for.
    @State private var drawn: (key: String, image: UIImage)?
    /// The file this view could not load.
    @State private var failed: String?

    private enum Mark {
        case file(String)
        case brand(svg: String, badge: String, mark: String?)
        case glyph(svg: String, multicolor: Bool)
        case initial
    }

    private var mark: Mark {
        if let urls {
            guard let url = urls.url(for: scheme), url != failed else { return .initial }
            return .file(url)
        }
        guard let icon, let colon = icon.firstIndex(of: ":") else { return .initial }
        let source = icon[..<colon], id = String(icon[icon.index(after: colon)...])
        if source == "brand", let entry = ConnectorMarks.brands[ConnectorMarks.brandOf[id] ?? id] {
            return .brand(svg: entry.svg, badge: entry.badge, mark: entry.mark)
        }
        if source == "glyph", let entry = ConnectorMarks.glyphs[id] {
            return .glyph(svg: entry.svg, multicolor: entry.multicolor)
        }
        return .initial
    }

    /// The instance whose files these are.
    private var instance: String { model?.workspace?.backend.displayOrigin ?? "" }

    /// The shipped mark's SVG, or nil.
    private var svg: String? {
        switch mark {
        case .brand(let svg, _, _), .glyph(let svg, _): return svg
        case .file, .initial: return nil
        }
    }

    private var side: CGFloat { size * 0.56 }

    /// What `drawn` is keyed by: the file's URL, or the SVG at its size and scale.
    private var key: String? {
        switch mark {
        case .file(let url): return "\(instance)|\(url)"
        case .brand(let svg, _, _), .glyph(let svg, _): return ConnectorMarkImages.key(svg, side: side, scale: displayScale)
        case .initial: return nil
        }
    }

    /// The drawn mark: this view's draw, else one kept from before, so a mark
    /// drawn once shows in the first frame.
    private var image: UIImage? {
        guard let key else { return nil }
        if let drawn, drawn.key == key { return drawn.image }
        switch mark {
        case .file(let url): return ConnectorIconFiles.cached(instance: instance, url: url)
        default: return ConnectorMarkImages.cached(key: key, scale: displayScale)
        }
    }

    var body: some View {
        let mark = mark
        ZStack {
            switch mark {
            case .file:
                if let image {
                    Image(uiImage: image).resizable().scaledToFit()
                } else {
                    // Blank until it is in, so no initial flashes before the mark.
                    tile
                }
            case .brand(_, let badge, let tint):
                RoundedRectangle(cornerRadius: 8, style: .continuous).fill(color(badge))
                    // A white badge keeps an edge on a white card, as a glyph's tile does.
                    .overlay { if badge == "white" { RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Palette.hair, lineWidth: 1) } }
                glyph(tint.map(color))
            case .glyph(_, let multicolor):
                tile
                glyph(multicolor ? nil : Palette.fg)
            case .initial:
                tile
                Text(verbatim: String(label.trimmingCharacters(in: .whitespacesAndNewlines).prefix(1)).uppercased())
                    .font(.system(size: size * 0.4, weight: .medium))
                    .foregroundStyle(Palette.sub)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
        .task(id: "\(key ?? "")|\(size)") {
            guard let key, image == nil else { return }
            switch mark {
            case .file(let url):
                guard let backend = model?.workspace?.backend else { return }
                if let loaded = await ConnectorIconFiles.image(instance: instance, url: url, backend: backend) {
                    drawn = (key, loaded)
                } else if !Task.isCancelled {
                    failed = url
                }
            case .brand(let svg, _, _), .glyph(let svg, _):
                if let loaded = await ConnectorMarkImages.image(svg, side: side, scale: displayScale) {
                    drawn = (key, loaded)
                }
            case .initial:
                return
            }
        }
    }

    private var tile: some View {
        RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(Palette.elevated)
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Palette.hair, lineWidth: 1))
    }

    /// The mark itself: a single-color one takes `tint`, a multicolor one keeps its colors.
    @ViewBuilder
    private func glyph(_ tint: Color?) -> some View {
        if let image = image {
            if let tint {
                Image(uiImage: image.withRenderingMode(.alwaysTemplate))
                    .resizable().scaledToFit()
                    .foregroundStyle(tint)
                    .frame(width: side, height: side)
            } else {
                Image(uiImage: image)
                    .resizable().scaledToFit()
                    .frame(width: side, height: side)
            }
        }
    }

    /// A badge color: a brand hex, white, or the theme's text or page color.
    private func color(_ name: String) -> Color {
        switch name {
        case "white": return .white
        case "foreground": return Palette.fg
        case "background": return Palette.bg
        default:
            let hex = UInt32(name.dropFirst(), radix: 16) ?? 0
            return Color(red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
        }
    }
}

/// Service marks the instance serves, by URL: in memory for the run and on
/// disk across launches. A URL carries the file's hash, so a file kept once
/// is never fetched again; a changed mark comes with a new URL.
@MainActor
enum ConnectorIconFiles {
    private static let memory = NSCache<NSString, UIImage>()

    /// A mark loaded before, from memory or disk, or nil.
    static func cached(instance: String, url: String) -> UIImage? {
        let key = "\(instance)|\(url)" as NSString
        if let image = memory.object(forKey: key) { return image }
        guard let data = ImageDiskCache.shared.data(instance: instance, key: url),
              let image = UIImage(data: data)
        else { return nil }
        memory.setObject(image, forKey: key)
        return image
    }

    /// The mark, fetched once and kept; nil when it cannot be loaded.
    static func image(instance: String, url: String, backend: RomeBackend) async -> UIImage? {
        if let image = cached(instance: instance, url: url) { return image }
        guard let data = try? await backend.publicFile(path: url), let image = UIImage(data: data) else { return nil }
        memory.setObject(image, forKey: "\(instance)|\(url)" as NSString)
        Task.detached(priority: .utility) { ImageDiskCache.shared.store(data, instance: instance, key: url) }
        return image
    }
}

/// Shipped connector marks as drawn, by SVG, size and screen scale: in memory
/// for the run and on disk across launches. Only an instance that predates
/// the marks' files needs them. Drawing one takes a hidden web view, one at a
/// time, which made every mark blink in after its page opened.
@MainActor
enum ConnectorMarkImages {
    private static let memory = NSCache<NSString, UIImage>()
    /// Marks are the same for every Rome: one folder for all.
    private static let folder = "connector-marks"

    static func key(_ svg: String, side: CGFloat, scale: CGFloat) -> String {
        "\(ImageDiskCache.hash(Data(svg.utf8)).prefix(16))-\(Int((side * scale).rounded()))"
    }

    /// A mark drawn before, from memory or disk, or nil.
    static func cached(key: String, scale: CGFloat) -> UIImage? {
        if let image = memory.object(forKey: key as NSString) { return image }
        guard let data = ImageDiskCache.shared.data(instance: folder, key: key),
              let image = UIImage(data: data, scale: scale)
        else { return nil }
        memory.setObject(image, forKey: key as NSString)
        return image
    }

    /// The mark, drawn once and kept.
    static func image(_ svg: String, side: CGFloat, scale: CGFloat) async -> UIImage? {
        let key = key(svg, side: side, scale: scale)
        if let image = cached(key: key, scale: scale) { return image }
        guard let image = await AppIconImage.decode(Data(svg.utf8), side: side) else { return nil }
        memory.setObject(image, forKey: key as NSString)
        if let png = image.pngData() {
            let folder = folder
            Task.detached(priority: .utility) { ImageDiskCache.shared.store(png, instance: folder, key: key) }
        }
        return image
    }
}
