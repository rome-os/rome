import SwiftUI

/// A card Chat shows to connect a service: its mark, its name, and one button
/// that connects it on this phone, as the web dashboard's connect card does.
struct ConnectCardView: View {
    let part: MessagePart.ConnectCardPart
    let phase: ConnectPhase
    let onConnect: () -> Void

    @Environment(\.chatLinkOpener) private var linkOpener

    /// Rome Cloud cannot connect it from here: say why, and point to Settings → Connections.
    private var unavailable: String? {
        guard case .romeOAuth(let url, let available, let reason, _) = part.connect,
              !available || (url ?? "").isEmpty
        else { return nil }
        return reason ?? String(localized: "Cannot be connected here")
    }

    var body: some View {
        HStack(spacing: 12) {
            ConnectorMark(urls: part.iconURLs, label: part.label, size: CardScale.connectMark)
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

    /// As a tapped link to Settings → Connections would.
    private func openSettings() {
        guard let link = URL(string: ConnectRunner.settingsConnectionsPath) else { return }
        _ = linkOpener?.run(link)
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
    /// `iconUrl` at all.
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

/// A service's mark: the PNG the instance serves for the color scheme, kept
/// on disk by its URL, which changes when the file does. Until it is in, a
/// blank tile, and the label's initial when the service has none or it fails.
/// A `template` mark is a logo in one color on nothing, drawn in the
/// foreground style, with no tile behind it.
struct ConnectorMark: View {
    var urls: ConnectorIconURLs?
    let label: String
    var size: CGFloat = 36
    var template = false

    @Environment(\.colorScheme) private var scheme
    @Environment(AppModel.self) private var model: AppModel?
    /// The mark drawn for this view, with the URL it was drawn for.
    @State private var drawn: (url: String, image: UIImage)?
    /// The file this view could not load.
    @State private var failed: String?

    /// The file to show; nil shows the initial.
    private var url: String? {
        guard let url = urls?.url(for: scheme), url != failed else { return nil }
        return url
    }

    /// The instance whose files these are.
    private var instance: String { model?.workspace?.backend.displayOrigin ?? "" }

    /// The drawn mark: this view's draw, else one kept from before, so a mark
    /// loaded once shows in the first frame.
    private var image: UIImage? {
        guard let url else { return nil }
        if let drawn, drawn.url == url { return drawn.image }
        return ConnectorIconFiles.cached(instance: instance, url: url)
    }

    var body: some View {
        ZStack {
            if url != nil {
                if let image {
                    Image(uiImage: image).renderingMode(template ? .template : .original).resizable().scaledToFit()
                } else {
                    // Blank until it is in, so no initial flashes before the mark.
                    tile
                }
            } else {
                tile
                Text(verbatim: String(label.trimmingCharacters(in: .whitespacesAndNewlines).prefix(1)).uppercased())
                    .font(.system(size: size * 0.4, weight: .medium))
                    .foregroundStyle(Palette.sub)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
        .task(id: "\(instance)|\(url ?? "")") {
            guard let url, image == nil, let backend = model?.workspace?.backend else { return }
            if let loaded = await ConnectorIconFiles.image(instance: instance, url: url, backend: backend) {
                drawn = (url, loaded)
            } else if !Task.isCancelled {
                failed = url
            }
        }
    }

    @ViewBuilder
    private var tile: some View {
        if template {
            Color.clear
        } else {
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Palette.elevated)
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Palette.hair, lineWidth: 1))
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
