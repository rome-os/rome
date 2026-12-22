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

    static let all: [String: Pair] = {
        guard let url = Bundle.main.url(forResource: "colors", withExtension: "json") else {
            fatalError("colors.json is not in \(Bundle.main.bundlePath)")
        }
        do {
            return try JSONDecoder().decode([String: Pair].self, from: Data(contentsOf: url))
        } catch {
            fatalError("colors.json does not read: \(error)")
        }
    }()

    /// The named color, following light and dark. Stops the app on a name
    /// the file lacks; `SharedColorsTests` checks every name the code uses.
    static func color(_ name: String) -> Color {
        guard let pair = all[name] else { fatalError("colors.json has no \(name)") }
        let (light, dark) = (pair.light.uiColor, pair.dark.uiColor)
        return Color(UIColor { $0.userInterfaceStyle == .dark ? dark : light })
    }
}
