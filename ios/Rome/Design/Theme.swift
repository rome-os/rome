import SwiftUI
import UIKit

/// The design's color tokens. Each one has a light and a dark value, taken
/// from the design boards (Ember theme). OKLCH values were converted to sRGB.
///
/// Each platform keeps its own copy of Rome's colors, and nothing checks
/// that the copies agree: this enum, the web's Ember theme in
/// `packages/web/src/lib/themes.ts`, and Android's
/// `android/app/src/main/java/cc/romeos/mobile/ui/Theme.kt`, which copies
/// this enum. A color changed here changes in those two files in the same
/// PR, unless the PR says why a platform keeps its own value. `bg` is also
/// repeated in `Assets.xcassets/LaunchBackground.colorset` and
/// `RomeWidget/AppsWidget.swift`.
enum Palette {
    static let bg = dynamic(0xF4F3EF, 0x0B0907)
    static let sheet = dynamic(0xF4F3EF, 0x120F0D)
    static let elevated = dynamic(0xFFFFFF, 0x191513)
    /// The status mark's badge: lighter than the page in dark mode, so the emoji reads.
    static let markFill = dynamic(0xFFFFFF, 0x4B433C)
    static let bubble = dynamic(0xEBE4DA, 0x1C1916)
    static let fill = dynamic(0xEFE9E1, 0x272320)
    /// Behind a task link's name: the text colour, faint, so it reads on any
    /// bubble, as the web's chip does (foreground at 7%). `fill` is nearly
    /// the Agent's bubble in light, and the chip vanished on it.
    static let taskChip = dynamic(rgba: (0x1A130F, 0.09), (0xFFFFFF, 0.12))
    static let fillStrong = dynamic(0xE8E1D7, 0x2A2523)
    static let pressed = dynamic(0xF1ECE5, 0x221E1C)
    static let drawer = dynamic(0xECE7DF, 0x050404)
    static let drawerField = dynamic(0xE3DCD1, 0x1E1A17)
    /// A second-level page (Settings, an app, Apple Health): a sheet over
    /// Chat or Apps. Gray in light, so white cards stand out; a step above
    /// the black first level in dark, so its top edge reads.
    static let secondaryPage = dynamic(0xEBE8E2, 0x1C1916)
    /// A card on a second-level page: a step above `secondaryPage`.
    static let secondaryCard = dynamic(0xFFFFFF, 0x2A2623)
    /// An icon tile or a track inside a `secondaryCard`.
    static let secondaryFill = dynamic(0xEFE9E1, 0x3A3430)
    /// The picked segment raised out of a `secondaryFill` track.
    static let segmentThumb = dynamic(0xFFFFFF, 0x5A524B)

    static let fg = dynamic(0x1A130F, 0xF4F3EF)
    static let sub = dynamic(0x7A6857, 0xB0A294)
    /// A step fainter than `sub`: a recessive note, such as a pinned chat's hint.
    static let faint = dynamic(0xA3968A, 0x80756B)
    static let hair = dynamic(rgba: (0x1A130F, 0.09), (0xFFFFFF, 0.08))
    static let glass = dynamic(rgba: (0xFFFFFF, 0.78), (0x1E1A17, 0.8))
    static let grabber = dynamic(rgba: (0x1A130F, 0.18), (0xFFFFFF, 0.22))
    static let scrim = dynamic(rgba: (0x1A130F, 0.25), (0x000000, 0.55))
    /// The dim behind a half-height sheet (`SheetDim`, `SheetScrim`): the
    /// page stays faintly there around the sheet.
    static let sheetScrim = dynamic(rgba: (0x000000, 0.20), (0x000000, 0.45))
    /// The page pushed aside by the open drawer: a step above the page,
    /// below the agent bubble in dark.
    static let drawerPage = dynamic(0xE4DED4, 0x151210)
    static let cardShadow = dynamic(rgba: (0x3C2814, 0.16), (0x000000, 0.5))
    static let softShadow = dynamic(rgba: (0x1A130F, 0.06), (0x000000, 0.3))
    /// Under the chat header's avatar, name tag and status capsule.
    static let avatarShadow = dynamic(rgba: (0x3C2814, 0.18), (0x000000, 0.35))

    static let primary = dynamic(0xD86F4C, 0xD86F4C)
    static let primaryIcon = dynamic(0xD86F4C, 0xE07C5A)
    static let primarySoft = dynamic(rgba: (0xD86F4C, 0.14), (0xD86F4C, 0.2))
    static let primaryText = dynamic(0xB4532F, 0xEE9A7C)

    static let destructive = dynamic(0xE0232B, 0xFF6056)
    /// The drawer's unread counts: the web sidebar's one red, the same in
    /// light and dark, with white numerals.
    static let unread = dynamic(0xE80010, 0xE80010)
    static let dangerSoft = dynamic(rgba: (0xE0232B, 0.09), (0xFF6056, 0.14))
    static let warning = dynamic(0xE9AB2B, 0xF3B94C)
    static let warningText = dynamic(0x8A5600, 0xF7C15F)
    static let warnSoft = dynamic(rgba: (0xE9AB2B, 0.17), (0xF3B94C, 0.14))
    static let warnRing = dynamic(rgba: (0xE9AB2B, 0.55), (0xF3B94C, 0.45))
    static let running = dynamic(0x0089ED, 0x39A3FF)
    static let runningText = dynamic(0x0069CA, 0x58B0FF)
    static let runningSoft = dynamic(rgba: (0x0089ED, 0.10), (0x39A3FF, 0.16))
    static let success = dynamic(0x5B7A4A, 0x4AC06C)
    /// A chart's plain bars, beside the highlighted ones.
    static let chartBar = dynamic(0xE3DBCF, 0x45403B)
    static let successSoft = dynamic(rgba: (0x5B7A4A, 0.12), (0x4AC06C, 0.14))
    /// Under the picture viewer's round buttons (close, share) and its
    /// pills (View original, Try again): the greys white at 14% and 18% make
    /// on black, but opaque, so a light picture under them cannot wash out
    /// their white icons and text. The viewer is dark in both appearances.
    static let viewerButton = dynamic(0x242424, 0x242424)
    static let viewerPill = dynamic(0x2E2E2E, 0x2E2E2E)
    /// Apple's Health pink (system pink): only the heart on the Apple Health page wears it.
    static let healthPink = dynamic(0xFF2D55, 0xFF375F)

    /// Letter tiles of apps with no icon, one per app by its name
    /// (`AppTile.colorIndex`), shared with the widget.
    static let appTiles: [Color] = AppTile.colors

    /// The stacking game: its three block tiers from light to deep, the
    /// base's stone, the ground under it, and the dusk its page shifts to
    /// as the tower rises.
    static let stackAction = dynamic(0xE2C79C, 0xB39466)
    static let stackSkill = dynamic(0xB9784F, 0x95583A)
    static let stackApp = primary
    static let stackStone = dynamic(0xCBC2B4, 0x3B342E)
    static let stackGround = dynamic(0xE7E1D7, 0x16120F)
    static let stackDusk = dynamic(0xF0DCCB, 0x1C1114)
    /// The giant "Rome" on the ground: a quiet neutral that reads clearly
    /// against the ground.
    static let stackWordmark = dynamic(0xD9D1C4, 0x28221E)
    /// The Colosseum on the game's horizon: a few steps off the sky, at
    /// any height of its dusk.
    static let stackHorizon = dynamic(rgba: (0x1A130F, 0.06), (0xF4F3EF, 0.055))

    /// `from` blended toward `to` by `amount` (0…1), in each appearance.
    static func blend(_ from: Color, _ to: Color, _ amount: CGFloat) -> Color {
        let t = min(1, max(0, amount))
        return Color(UIColor { traits in
            let a = UIColor(from).resolvedColor(with: traits)
            let b = UIColor(to).resolvedColor(with: traits)
            var (r1, g1, b1, a1) = (CGFloat(0), CGFloat(0), CGFloat(0), CGFloat(0))
            var (r2, g2, b2, a2) = (CGFloat(0), CGFloat(0), CGFloat(0), CGFloat(0))
            a.getRed(&r1, green: &g1, blue: &b1, alpha: &a1)
            b.getRed(&r2, green: &g2, blue: &b2, alpha: &a2)
            return UIColor(red: r1 + (r2 - r1) * t, green: g1 + (g2 - g1) * t, blue: b1 + (b2 - b1) * t, alpha: a1 + (a2 - a1) * t)
        })
    }

    private static func dynamic(_ light: UInt32, _ dark: UInt32) -> Color {
        dynamic(rgba: (light, 1), (dark, 1))
    }

    private static func dynamic(rgba light: (UInt32, Double), _ dark: (UInt32, Double)) -> Color {
        Color(UIColor { traits in
            let (hex, alpha) = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: alpha
            )
        })
    }
}

/// Corner radii and spacing the boards repeat.
enum Metrics {
    static let pagePadding: CGFloat = 16
    static let bubbleRadius: CGFloat = 20
    static let bubbleTight: CGFloat = 4
    static let cardRadius: CGFloat = 18
    static let groupRadius: CGFloat = 16
    static let bigCardRadius: CGFloat = 18
    static let bubbleMaxWidthRatio: CGFloat = 0.78
    /// The widest a conversation runs, its page padding included. On a phone
    /// the screen is narrower; on an iPad the column stays this wide and
    /// centered, so a line never runs across the whole screen.
    static let readableWidth: CGFloat = 720
    /// The widest a full-width button grows, as on the largest phone; an
    /// iPad's page keeps its buttons this wide and centered.
    static let buttonWidth: CGFloat = 400

    /// The width a conversation's column takes in a container this wide.
    static func column(_ container: CGFloat) -> CGFloat {
        min(container, readableWidth)
    }
}

extension View {
    /// The one width rule of a transcript: left aligned, up to the column's
    /// right edge, so the right edges of cards and long bubbles line up. A
    /// light card or a bubble hugs its content inside this width; an
    /// interactive card also asks `fillsBubbleWidth()` and takes all of it.
    /// A tinted message's tint goes on before the width, so it hugs the bubble.
    func bubbleWidth() -> some View {
        modifier(BubbleWidth())
    }

    /// Put inside a bubble's padding: text that wraps takes the whole width
    /// it is offered, and text on one line keeps its own width.
    func fillsWidthWhenWrapped() -> some View {
        FillsWidthWhenWrapped { self }
    }

    /// Put before a card's background: the card takes the whole width
    /// `bubbleWidth()` leaves it.
    func fillsBubbleWidth() -> some View {
        frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Keeps a conversation's rows, composer and banners in one centered
    /// column of `Metrics.readableWidth` at most (DESIGN.md 4).
    func readableColumn() -> some View {
        frame(maxWidth: Metrics.readableWidth).frame(maxWidth: .infinity)
    }
}

private struct BubbleWidth: ViewModifier {
    @Environment(\.rowTinted) private var tinted

    func body(content: Content) -> some View {
        content
            .tinted(tinted)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// `fillsWidthWhenWrapped()`. Text breaks between words, so wrapped text is
/// only as wide as its longest line, which can be well short of the width it
/// was offered. A wrapped bubble then came out narrower than a bubble whose
/// text fits on one line.
private struct FillsWidthWhenWrapped: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let subview = subviews.first else { return .zero }
        let fitted = subview.sizeThatFits(proposal)
        // Content that already fills the width (code, a table, a picture) needs no second pass.
        guard let width = proposal.width, width.isFinite, fitted.width < width else { return fitted }
        let wraps = subview.sizeThatFits(.unspecified).width > width
        return CGSize(width: wraps ? width : fitted.width, height: fitted.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: bounds.width, height: proposal.height))
    }
}

/// One scale for every card a chat draws, kept at the size of the chat's
/// own text: a card's title is the bubble's size and only bolder, its body
/// a step smaller, so a card never speaks louder than the conversation
/// (DESIGN.md 3 and 4).
enum CardScale {
    /// The card's title, semibold: the bubble's body size.
    static let title: CGFloat = 16
    /// Body text, option labels, field values.
    static let body: CGFloat = 15
    /// The small grey label above a title ("Needs approval", "Task"), regular.
    static let label: CGFloat = 12
    /// Secondary lines and field labels.
    static let caption: CGFloat = 13
    /// Inside a card's edge.
    static let paddingH: CGFloat = 14
    static let paddingV: CGFloat = 12
    /// A box inside a card: a card's fields, a question's options.
    static let fieldCorner: CGFloat = 12
    /// Above and below each row of fields.
    static let fieldRowPadding: CGFloat = 8
    /// The square behind a card's glyph, and the glyph.
    static let iconBox: CGFloat = 30
    static let iconGlyph: CGFloat = 15
    static let iconCorner: CGFloat = 9
    /// A service's mark on a connect card.
    static let connectMark: CGFloat = 32
    /// A card's main buttons (Approve, Reject).
    static let buttonHeight: CGFloat = 40
    static let buttonFont: CGFloat = 16
    /// A question's option row.
    static let optionMinHeight: CGFloat = 40
    /// A small action beside a row (Connect, Open).
    static let actionHeight: CGFloat = 32
    static let actionFont: CGFloat = 14
}

extension View {
    /// A card's padding on the shared scale.
    func cardPadding() -> some View {
        padding(.horizontal, CardScale.paddingH).padding(.vertical, CardScale.paddingV)
    }
}

extension EnvironmentValues {
    /// The background of a page that can sit beside the drawer. The shell
    /// moves it toward `Palette.drawerPage` as the drawer opens.
    @Entry var pageBackground: Color = Palette.bg
}

/// Paints the page's background from the environment.
private struct PageBackground: ViewModifier {
    @Environment(\.pageBackground) private var color

    func body(content: Content) -> some View {
        content.background(color.ignoresSafeArea())
    }
}

extension View {
    /// The page background of a page that can sit beside the drawer.
    func pageBackground() -> some View { modifier(PageBackground()) }

    /// The background of a second-level page, which covers Chat or Apps from
    /// the bottom (DESIGN.md 12). Its header's fade takes the same color.
    func secondaryPageBackground() -> some View {
        background(Palette.secondaryPage.ignoresSafeArea())
            .environment(\.pageBackground, Palette.secondaryPage)
    }

    /// The design's "soft" elevation: a hairline ring plus a faint two-layer drop shadow.
    func softElevation(radius: CGFloat) -> some View {
        self
            .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Palette.hair, lineWidth: 0.5))
            .shadow(color: Palette.softShadow, radius: 7, x: 0, y: 4)
    }

    /// A hairline ring with no shadow.
    func hairline(radius: CGFloat) -> some View {
        overlay(RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(Palette.hair, lineWidth: 0.5))
    }
}
