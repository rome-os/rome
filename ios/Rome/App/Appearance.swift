import Observation
import SwiftUI
import UIKit

/// Light, dark, or the system's choice: one setting for the whole app, kept
/// on this phone across sign-out, apart from the web dashboard's.
enum Appearance: String, CaseIterable, Identifiable, Sendable {
    case automatic, light, dark

    var id: String { rawValue }

    var title: LocalizedStringKey {
        switch self {
        case .automatic: return "Automatic"
        case .light: return "Light"
        case .dark: return "Dark"
        }
    }

    var style: UIUserInterfaceStyle {
        switch self {
        case .automatic: return .unspecified
        case .light: return .light
        case .dark: return .dark
        }
    }
}

/// The id of the theme on screen, on every window. SwiftUI draws again by
/// itself (`SharedColors.color`); this makes UIKit read again the colors its views hold.
private struct ColorThemeTrait: UITraitDefinition {
    static let defaultValue = ""
    static let affectsColorAppearance = true
}

/// Holds the setting and the color theme, and applies both to every window of
/// the app, so sheets, menus and system pickers follow them too, at once.
@MainActor
@Observable
final class AppearanceSetting {
    static let key = "appearance"
    static let themeKey = "theme"

    private(set) var current: Appearance
    /// One of the dashboard's themes; Ember until one is picked, or when this build lacks the one kept.
    private(set) var theme: SharedColors.Theme
    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        current = defaults.string(forKey: Self.key).flatMap(Appearance.init(rawValue:)) ?? .automatic
        let kept = defaults.string(forKey: Self.themeKey)
        theme = SharedColors.themes.first { $0.id == kept } ?? SharedColors.themes[0]
    }

    func set(_ appearance: Appearance) {
        current = appearance
        defaults.set(appearance.rawValue, forKey: Self.key)
        apply()
    }

    func set(_ theme: SharedColors.Theme) {
        self.theme = theme
        defaults.set(theme.id, forKey: Self.themeKey)
        apply()
    }

    /// Shows the theme, and sets the style on every window of every scene.
    func apply() {
        if SharedColors.themeID != theme.id { SharedColors.show(theme) }
        #if DEBUG
        // Snapshot runs pick light and dark themselves.
        if SnapshotRunner.directory != nil { return }
        #endif
        for scene in UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }) {
            for window in scene.windows {
                window.overrideUserInterfaceStyle = current.style
                window.traitOverrides[ColorThemeTrait.self] = theme.id
            }
        }
    }
}
