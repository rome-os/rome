import SwiftUI
import Testing
import UIKit
@testable import Rome

@MainActor
@Suite struct BubbleFoldTests {
    /// The reply's laid-out height at a bubble's text width.
    private func height(_ text: String) -> CGFloat {
        let host = UIHostingController(rootView: MarkdownText(source: text).environment(\.dynamicTypeSize, .large))
        return host.sizeThatFits(in: CGSize(width: 260, height: CGFloat.greatestFiniteMagnitude)).height
    }

    private func folds(_ text: String) -> Bool {
        AgentBubble.folds(height: height(text), size: .large)
    }

    @Test func aShortReplyDoesNotFold() {
        #expect(!folds("Got it."))
        #expect(!folds(Array(repeating: "line", count: 22).joined(separator: "\n")))
    }

    @Test func aLongReplyFolds() {
        #expect(folds(Array(repeating: "line", count: 30).joined(separator: "\n")))
    }

    /// Fifteen lines of thirty Chinese characters wrap to about twice as many lines.
    @Test func aLongChineseReplyFoldsToo() {
        let line = String(repeating: "这是一段比较长的中文回复内容", count: 2)
        #expect(folds(Array(repeating: line, count: 15).joined(separator: "\n")))
    }

    @Test func theFoldGrowsWithTheTextSize() {
        #expect(AgentBubble.foldHeight(for: .xxLarge) > AgentBubble.foldHeight(for: .large))
    }
}

@MainActor
@Suite struct DrawerPageTests {
    private func rgb(_ color: Color, dark: Bool) -> [CGFloat] {
        let resolved = UIColor(color).resolvedColor(with: UITraitCollection(userInterfaceStyle: dark ? .dark : .light))
        var (r, g, b, a) = (CGFloat(0), CGFloat(0), CGFloat(0), CGFloat(0))
        resolved.getRed(&r, green: &g, blue: &b, alpha: &a)
        return [r, g, b].map { ($0 * 255).rounded() }
    }

    @Test func thePageMovesTowardItsDrawerColorWithTheDrawer() {
        for dark in [false, true] {
            #expect(rgb(Palette.blend(Palette.bg, Palette.drawerPage, 0), dark: dark) == rgb(Palette.bg, dark: dark))
            #expect(rgb(Palette.blend(Palette.bg, Palette.drawerPage, 1), dark: dark) == rgb(Palette.drawerPage, dark: dark))
        }
    }

    @Test func inDarkItIsNeitherThePageNorTheBubble() {
        let page = rgb(Palette.drawerPage, dark: true)
        #expect(page != rgb(Palette.bg, dark: true))
        #expect(page != rgb(Palette.bubble, dark: true))
        // Between the two.
        #expect(page[0] > rgb(Palette.bg, dark: true)[0] && page[0] < rgb(Palette.bubble, dark: true)[0])
    }
}

@Suite struct BackToBottomTests {
    let height: CGFloat = 600

    @Test func showsPastOneScreen() {
        #expect(!BackToBottom.shows(false, distance: 550, height: height))
        #expect(BackToBottom.shows(false, distance: 601, height: height))
    }

    @Test func hidesOnlyWellInsideTheLine() {
        // Between 0.6 and 1 screen it keeps what it was: no flicker.
        #expect(BackToBottom.shows(true, distance: 450, height: height))
        #expect(!BackToBottom.shows(false, distance: 450, height: height))
        #expect(!BackToBottom.shows(true, distance: 350, height: height))
    }

    @Test func nothingBeforeTheListIsMeasured() {
        #expect(!BackToBottom.shows(false, distance: 5000, height: 0))
    }

    /// Something new while reading just above the bottom: the button shows at once.
    @Test func showsWithUnseenAtAShortDistance() {
        let far = BackToBottom.shows(false, distance: 200, height: height)
        #expect(!BackToBottom.visible(far: far, unseen: 0, following: false))
        #expect(BackToBottom.visible(far: far, unseen: 1, following: false))
        // At the bottom, new rows just show; no button.
        #expect(!BackToBottom.visible(far: far, unseen: 1, following: true))
        #expect(BackToBottom.visible(far: true, unseen: 0, following: false))
    }

    /// Read from a phone: header and banner above, the keyboard below.
    @Test func theBottomIsZeroWithTheKeyboardUp() {
        // An 874 pt list with the keyboard and composer (392 pt) under it.
        #expect(BackToBottom.distance(contentHeight: 2878, offset: 2395.67, viewHeight: 874, bottomInset: 392) < 1)
        // The composer alone (98 pt) under it.
        #expect(BackToBottom.distance(contentHeight: 2878, offset: 2102, viewHeight: 874, bottomInset: 98) == 0)
        #expect(BackToBottom.distance(contentHeight: 2878, offset: 2062, viewHeight: 874, bottomInset: 98) == 40)
    }
}

@Suite struct UserBubbleMarkTests {
    @Test func aMessageWithTextKeepsItsMarkOnTheBubble() {
        #expect(!UserBubble.badgeOnPhotos(text: "厨房这样改可以吗？", quoteInBubble: false))
        #expect(!UserBubble.badgeOnPhotos(text: "", quoteInBubble: true), "a quote draws a bubble too")
        #expect(UserBubble.badgeOnPhotos(text: "", quoteInBubble: false), "photos alone carry it")
    }
}

@MainActor
@Suite struct BubbleWrapTests {
    /// The text's width in a bubble 260 pt wide.
    private func width(_ text: String) -> CGFloat {
        let host = UIHostingController(rootView: Text(verbatim: text).romeFont(16).fillsWidthWhenWrapped())
        return host.sizeThatFits(in: CGSize(width: 260, height: CGFloat.greatestFiniteMagnitude)).width
    }

    @Test func wrappedTextFillsTheWidth() {
        #expect(width("今天的摘要：两个任务在等你，一个在跑。出版社回信了，说书稿下周一前可以看。") == 260)
        #expect(width("The publisher wrote back and says the draft can be read before next Monday.") == 260)
    }

    @Test func textOnOneLineKeepsItsWidth() {
        #expect(width("Got it.") < 100)
        // Short lines broken by hand do not wrap.
        #expect(width("Yes\nNo") < 100)
    }
}

@Suite struct SentPhotoShapeTests {
    @Test func onePhotoKeepsItsShapeInsideTheBox() {
        let box = CGSize(width: 320, height: 240)
        #expect(UserImageShape.fitted(CGSize(width: 1600, height: 1200), in: box) == CGSize(width: 320, height: 240))
        #expect(UserImageShape.fitted(CGSize(width: 1920, height: 1080), in: box) == CGSize(width: 320, height: 180), "a wide one is held by the width")
        #expect(UserImageShape.fitted(CGSize(width: 1200, height: 1600), in: box) == CGSize(width: 180, height: 240), "a tall one is held by the height")
        #expect(UserImageShape.fitted(CGSize(width: 100, height: 80), in: box) == CGSize(width: 100, height: 80), "a small one is not blown up")
    }
}

@MainActor
@Suite struct TrailingFlowTests {
    /// The size of three 132 pt squares laid out in `width`.
    private func size(in width: CGFloat) -> CGSize {
        let host = UIHostingController(rootView: TrailingFlow(spacing: 6) {
            ForEach(0..<3, id: \.self) { _ in Color.red.frame(width: 132, height: 132) }
        })
        return host.sizeThatFits(in: CGSize(width: width, height: CGFloat.greatestFiniteMagnitude))
    }

    @Test func squaresShareALineWhileTheyFit() {
        #expect(size(in: 500) == CGSize(width: 408, height: 132))
    }

    @Test func squaresWrapWhereTheWidthRunsOut() {
        #expect(size(in: 300) == CGSize(width: 270, height: 270), "two on the first line, one under them")
        #expect(size(in: 140) == CGSize(width: 132, height: 408), "one to a line when only one fits")
    }
}

@MainActor
@Suite struct AspectWidthTests {
    private func size(width: CGFloat, height: CGFloat) -> CGSize {
        let host = UIHostingController(rootView: AspectWidth(aspect: 4.0 / 3.0, maxWidth: 320) { Color.red })
        return host.sizeThatFits(in: CGSize(width: width, height: height))
    }

    @Test func keepsItsShapeWhateverHeightItIsOffered() {
        #expect(size(width: 500, height: .greatestFiniteMagnitude) == CGSize(width: 320, height: 240))
        // A row measured with the placeholder offers 180; the photo still takes its own height.
        let squeezed = size(width: 314, height: 180)
        #expect(squeezed.width == 314)
        #expect(abs(squeezed.height - 235.5) < 0.5, "it rounds to the screen's pixels")
    }
}
