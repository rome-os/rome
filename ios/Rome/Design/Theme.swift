import SwiftUI
import UIKit

/// The design's color tokens (Ember theme). Their light and dark values are
/// in `design/colors.json`, which Android reads too. The web keeps its own
/// Ember palette in `packages/web/src/lib/themes.ts`, and nothing checks that
/// the two agree: a color changed in one changes in the other in the same PR,
/// unless the PR says why they differ.
enum Palette {
    static let bg = color("bg")
    static let sheet = color("sheet")
    static let elevated = color("elevated")
    /// The status mark's badge: lighter than the page in dark mode, so the emoji reads.
    static let markFill = color("markFill")
    static let bubble = color("bubble")
    static let fill = color("fill")
    /// Behind a task link's name: the text colour, faint, so it reads on any
    /// bubble, as the web's chip does (foreground at 7%). `fill` is nearly
    /// the Agent's bubble in light, and the chip vanished on it.
    static let taskChip = color("taskChip")
    static let fillStrong = color("fillStrong")
    static let pressed = color("pressed")
    static let drawer = color("drawer")
    static let drawerField = color("drawerField")
    /// A second-level page (Settings, an app, Apple Health): a sheet over
    /// Chat or Apps. Gray in light, so white cards stand out; a step above
    /// the black first level in dark, so its top edge reads.
    static let secondaryPage = color("secondaryPage")
    /// A card on a second-level page: a step above `secondaryPage`.
    static let secondaryCard = color("secondaryCard")
    /// An icon tile or a track inside a `secondaryCard`.
    static let secondaryFill = color("secondaryFill")
    /// The picked segment raised out of a `secondaryFill` track.
    static let segmentThumb = color("segmentThumb")

    static let fg = color("fg")
    static let sub = color("sub")
    /// A step fainter than `sub`: a recessive note, such as a pinned chat's hint.
    static let faint = color("faint")
    static let hair = color("hair")
    static let glass = color("glass")
    static let grabber = color("grabber")
    static let scrim = color("scrim")
    /// The dim behind a half-height sheet (`SheetDim`, `SheetScrim`): the
    /// page stays faintly there around the sheet.
    static let sheetScrim = color("sheetScrim")
    /// The page pushed aside by the open drawer: a step above the page,
    /// below the agent bubble in dark.
    static let drawerPage = color("drawerPage")
    static let cardShadow = color("cardShadow")
    static let softShadow = color("softShadow")
    /// Under the chat header's avatar, name tag and status capsule.
    static let avatarShadow = color("avatarShadow")

    static let primary = color("primary")
    static let primaryIcon = color("primaryIcon")
    static let primarySoft = color("primarySoft")
    static let primaryText = color("primaryText")

    static let destructive = color("destructive")
    /// The drawer's unread counts: the web sidebar's one red, the same in
    /// light and dark, with white numerals.
    static let unread = color("unread")
    static let dangerSoft = color("dangerSoft")
    static let warning = color("warning")
    static let warningText = color("warningText")
    static let warnSoft = color("warnSoft")
    static let warnRing = color("warnRing")
    static let running = color("running")
    static let runningText = color("runningText")
    static let runningSoft = color("runningSoft")
    static let success = color("success")
    /// A chart's plain bars, beside the highlighted ones.
    static let chartBar = color("chartBar")
    static let successSoft = color("successSoft")
    /// Under the picture viewer's round buttons (close, share) and its
    /// pills (View original, Try again): the greys white at 14% and 18% make
    /// on black, but opaque, so a light picture under them cannot wash out
    /// their white icons and text. The viewer is dark in both appearances.
    static let viewerButton = color("viewerButton")
    static let viewerPill = color("viewerPill")
    /// The message field while the microphone is held: solid, and a step above
    /// the Agent's bubble in dark, so it stands apart from the chat behind it.
    static let holdPanel = color("holdPanel")
    /// The hold area and Cancel and Edit around it: at rest, and brighter where
    /// the finger is, from the part's upper to its lower edge.
    static let holdRest = color("holdRest")
    static let holdHigh = color("holdHigh")
    static let holdLow = color("holdLow")
    /// The thin light along their upper edges, at rest and under the finger.
    static let holdRestEdge = color("holdRestEdge")
    static let holdEdge = color("holdEdge")
    /// What they say, away from the finger, and Cancel under it.
    static let holdMuted = color("holdMuted")
    static let holdCancel = color("holdCancel")
    /// Apple's Health pink (system pink): only the heart on the Apple Health page wears it.
    static let healthPink = color("healthPink")

    /// Letter tiles of apps with no icon, one per app by its name
    /// (`AppTile.colorIndex`), shared with the widget.
    static let appTiles: [Color] = AppTile.colors

    /// The stacking game: its three block tiers from light to deep, the
    /// base's stone, the ground under it, and the dusk its page shifts to
    /// as the tower rises.
    static let stackAction = color("stackAction")
    static let stackSkill = color("stackSkill")
    static let stackApp = primary
    static let stackStone = color("stackStone")
    static let stackGround = color("stackGround")
    static let stackDusk = color("stackDusk")
    /// The giant "Rome" on the ground: a quiet neutral that reads clearly
    /// against the ground.
    static let stackWordmark = color("stackWordmark")
    /// The Colosseum on the game's horizon: a few steps off the sky, at
    /// any height of its dusk.
    static let stackHorizon = color("stackHorizon")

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

    private static func color(_ name: String) -> Color { SharedColors.color(name) }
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
