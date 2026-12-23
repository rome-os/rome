import Observation
import os
import SwiftUI
import UIKit

/// The colors both native apps draw with, read from `design/colors.json`,
/// which the app and the widget each carry in their bundle.
enum SharedColors {
    struct Shade: Decodable, Equatable {
        let hex: UInt32
        let alpha: Double

        private enum CodingKeys: CodingKey { case hex, alpha }

        /// `"#F4F3EF"`, or `{ "hex": "#FFFFFF", "alpha": 0.78 }`.
        init(from decoder: Decoder) throws {
            let text: String
            if let opaque = try? decoder.singleValueContainer().decode(String.self) {
                text = opaque
                alpha = 1
            } else {
                let fields = try decoder.container(keyedBy: CodingKeys.self)
                text = try fields.decode(String.self, forKey: .hex)
                alpha = try fields.decode(Double.self, forKey: .alpha)
            }
            guard text.count == 7, text.hasPrefix("#"), let value = UInt32(text.dropFirst(), radix: 16) else {
                throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "\(text) is not #RRGGBB"))
            }
            hex = value
        }

        /// Black, white or a gray: no hue.
        var isGray: Bool { hex >> 16 == (hex >> 8) & 0xFF && hex >> 16 == hex & 0xFF }

        var uiColor: UIColor {
            UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: alpha
            )
        }
    }

    struct Pair: Decodable {
        let light: Shade
        let dark: Shade
    }

    /// One of the dashboard's themes, from `design/themes.json`: the colors it changes, over `all`.
    struct Theme: Decodable, Identifiable {
        let id: String
        let name: String
        let colors: [String: Pair]

        /// The theme's value for a color; nil for a name `colors.json` lacks.
        func pair(_ name: String) -> Pair? { colors[name] ?? all[name] }
    }

    /// Ember's colors, the ones a theme changes some of.
    static let all: [String: Pair] = read("colors")

    /// Every theme, in the order the picker shows them. The first, Ember, changes nothing.
    static let themes: [Theme] = read("themes")

    private static func read<Content: Decodable>(_ file: String) -> Content {
        guard let url = Bundle.main.url(forResource: file, withExtension: "json") else {
            fatalError("\(file).json is not in \(Bundle.main.bundlePath)")
        }
        do {
            return try JSONDecoder().decode(Content.self, from: Data(contentsOf: url))
        } catch {
            fatalError("\(file).json does not read: \(error)")
        }
    }

    private static let shown = ShownTheme()

    /// The id of the theme on screen; always Ember in the widget, which no
    /// theme reaches. A view that reads it draws again when it changes.
    static var themeID: String { shown.colors.id }

    /// Whether links need a line under them: Slate's are the text's own black
    /// or white, so color alone does not mark them.
    static var underlinesLinks: Bool { shown.colors.underlinesLinks }

    /// Draws every color in `theme` from now on.
    static func show(_ theme: Theme) {
        shown.colors = Shades(theme: theme)
    }

    /// The named color in the theme on screen, following light and dark. Read
    /// it in a view's body, which draws again on a new theme. Stops the app on
    /// a name the file lacks; `SharedColorsTests` checks every name the code uses.
    static func color(_ name: String) -> Color {
        guard let color = shown.colors.named[name] else { fatalError("colors.json has no \(name)") }
        return color
    }

    /// Every color of one theme, made once: the text of a chat reads several for each row.
    private struct Shades: Sendable {
        let id: String
        let underlinesLinks: Bool
        let named: [String: Color]
        let shades: [String: (light: UIColor, dark: UIColor)]

        init(theme: Theme?) {
            id = theme?.id ?? "ember"
            underlinesLinks = theme?.pair("primaryText")?.light.isGray ?? false
            shades = all.reduce(into: [:]) { shades, entry in
                let pair = theme?.colors[entry.key] ?? entry.value
                shades[entry.key] = (pair.light.uiColor, pair.dark.uiColor)
            }
            // New instances for each theme, so SwiftUI sees that a color changed. What UIKit holds
            // on to (attributed text, a tint) resolves in the theme on screen when it is drawn again.
            named = all.keys.reduce(into: [:]) { named, name in
                named[name] = Color(UIColor { traits in
                    let shade = shown.untracked.shades[name]!
                    return traits.userInterfaceStyle == .dark ? shade.dark : shade.light
                })
            }
        }
    }

    /// The colors on screen. Observable by hand because colors are also read off the main thread
    /// (a diagram, parsed Markdown), which `@Observable` does not make safe.
    private final class ShownTheme: Observable, Sendable {
        private let registrar = ObservationRegistrar()
        private let held = OSAllocatedUnfairLock(initialState: Shades(theme: nil))

        var untracked: Shades { held.withLock { $0 } }

        var colors: Shades {
            get {
                registrar.access(self, keyPath: \.colors)
                return untracked
            }
            set { registrar.withMutation(of: self, keyPath: \.colors) { held.withLock { $0 = newValue } } }
        }
    }
}
