import SwiftUI

/// A design point size that grows with Dynamic Type, the way the body style does.
struct ScaledFont: ViewModifier {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let size: CGFloat
    var weight: Font.Weight = .regular
    var design: Font.Design = .default
    var monospacedDigits = false

    func body(content: Content) -> some View {
        var font = Font.system(size: Self.scaled(size, for: dynamicTypeSize), weight: weight, design: design)
        if monospacedDigits { font = font.monospacedDigit() }
        return content.font(font)
    }
}

extension ScaledFont {
    /// The body style's point size at each text size; everything scales with it.
    /// A table, not `UIFontMetrics`, which on Mac Catalyst answers the default
    /// size for every text size.
    nonisolated static func bodySize(for dynamicTypeSize: DynamicTypeSize) -> CGFloat {
        switch dynamicTypeSize {
        case .xSmall: 14
        case .small: 15
        case .medium: 16
        case .large: 17
        case .xLarge: 19
        case .xxLarge: 21
        case .xxxLarge: 23
        case .accessibility1: 28
        case .accessibility2: 33
        case .accessibility3: 40
        case .accessibility4: 47
        case .accessibility5: 53
        @unknown default: 17
        }
    }

    static func scaled(_ size: CGFloat, for dynamicTypeSize: DynamicTypeSize) -> CGFloat {
        (size * bodySize(for: dynamicTypeSize) / 17).rounded()
    }
}

extension View {
    /// The app's type: a design point size and weight that scale with Dynamic Type.
    func romeFont(_ size: CGFloat, _ weight: Font.Weight = .regular, design: Font.Design = .default, monospacedDigits: Bool = false) -> some View {
        modifier(ScaledFont(size: size, weight: weight, design: design, monospacedDigits: monospacedDigits))
    }
}
