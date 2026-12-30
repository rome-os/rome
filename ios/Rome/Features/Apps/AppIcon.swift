import SwiftUI

/// The app's own icon from the instance, or a tile with its first letter in
/// the app's own color.
struct AppIcon: View {
    let app: InstalledApp
    let backend: RomeBackend
    let size: CGFloat
    /// The icon as drawn last time, from disk, so it shows in the first frame.
    @State private var image: UIImage?

    init(app: InstalledApp, backend: RomeBackend, size: CGFloat) {
        self.app = app
        self.backend = backend
        self.size = size
        _image = State(initialValue: app.iconUrl == nil ? nil : CachedImage.cached(instance: backend.displayOrigin, key: Self.cacheKey(app)))
    }

    static func cacheKey(_ app: InstalledApp) -> String { "app-icon-\(app.id)" }

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                // A fixed size: the tile does not grow with the text setting.
                Text(verbatim: String(app.name.prefix(1)).uppercased())
                    .font(.system(size: size * 0.45, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Palette.appTiles[AppTile.colorIndex(for: app.name)])
            }
        }
        .frame(width: size, height: size)
        // The home screen's continuous corner, about 22.5% of the side.
        .clipShape(RoundedRectangle(cornerRadius: size * 0.225, style: .continuous))
        .accessibilityHidden(true)
        .task(id: "\(app.id)|\(app.iconUrl ?? "")|\(app.version ?? "")") {
            let key = Self.cacheKey(app)
            let instance = backend.displayOrigin
            // Another app's icon never stays on a reused cell.
            image = app.iconUrl == nil ? nil : CachedImage.cached(instance: instance, key: key)
            guard let icon = app.iconUrl, icon.hasPrefix("/api/") else { return }
            // Checked again in the background; replaced only when it changed.
            // Through the instance's client: the icon needs this person's session.
            let side = size
            if let fresh = await CachedImage.refresh(
                instance: instance, key: key, version: app.version, account: backend.account,
                fetch: { try await backend.apiFile(path: String(icon.dropFirst(4)), query: nil) },
                draw: { await AppIconImage.decode($0, side: side) }
            ) {
                image = fresh
            }
        }
    }
}

/// The letter tile of an app with no icon.
enum AppTile {
    /// One per app by its name; white letters read on each, light and dark.
    static let colors: [Color] = [
        dynamic(0xD86F4C, 0xC4603F), // ember
        dynamic(0x2E8F84, 0x2A8075), // teal
        dynamic(0x3B74C9, 0x3768B5), // blue
        dynamic(0x8460C8, 0x7655B4), // violet
        dynamic(0x4E8B47, 0x467D40), // green
        dynamic(0xC9506F, 0xB44864), // rose
    ]

    /// The tile's color in `colors`, the same for a name on every launch and
    /// every phone: Swift's own hash changes per launch.
    static func colorIndex(for name: String, count: Int = colors.count) -> Int {
        var hash: UInt32 = 2_166_136_261
        for scalar in name.lowercased().unicodeScalars {
            hash = (hash ^ scalar.value) &* 16_777_619
        }
        return Int(hash % UInt32(count))
    }

    private static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: 1
            )
        })
    }
}
