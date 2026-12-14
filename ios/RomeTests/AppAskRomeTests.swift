import Foundation
import Testing
import UIKit
import WebKit
@testable import Rome

/// Ask Rome on text selected in an app's sheet: the comment it makes, the
/// edit menu item, the chip, and the text the send carries.
@MainActor
@Suite struct AppAskRomeTests {
    private let mirror = CommentDraft.App(appId: "mirror", name: "Mirror", page: "/apps/mirror/weekly?week=48")

    private func settle() async {
        for _ in 0..<20 { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func thePageIsTheDashboardsAddressOfTheOneShown() {
        let shown = URL(string: "https://rome.example/full/apps/mirror/weekly?week=48")
        #expect(AppQuote.page(of: shown, appId: "mirror") == "/apps/mirror/weekly?week=48")
        // Demo data shows an inline page: the app's home.
        #expect(AppQuote.page(of: nil, appId: "mirror") == "/apps/mirror")
        #expect(AppQuote.page(of: URL(string: "https://rome.example/settings"), appId: "mirror") == "/apps/mirror")
    }

    @Test func theLabelNamesTheAppAndThePagesRoute() {
        #expect(AppQuote.label(mirror) == "Mirror · weekly")
        #expect(AppQuote.label(CommentDraft.App(appId: "mirror", name: "Mirror", page: "/apps/mirror")) == "Mirror")
        #expect(AppQuote.label(CommentDraft.App(appId: "mirror", name: "Mirror", page: "/apps/mirror/?tab=1")) == "Mirror")
    }

    @Test func aSelectionBecomesACommentThatQuotesNoMessage() throws {
        let comment = try #require(AppQuote.comment(text: "  12 this week\n", appId: "mirror", name: "Mirror", page: URL(string: "https://rome.example/full/apps/mirror/weekly")))
        #expect(comment.app == CommentDraft.App(appId: "mirror", name: "Mirror", page: "/apps/mirror/weekly"))
        #expect(comment.quotes == [CommentDraft.Quote(messageId: "", text: "12 this week", author: "app", name: "Mirror")])
        #expect(AppQuote.comment(text: " \n ", appId: "mirror", name: "Mirror", page: nil) == nil)
        // Cut as a reply's quote is.
        let long = try #require(AppQuote.comment(text: String(repeating: "a", count: 1200), appId: "mirror", name: "Mirror", page: nil))
        #expect(long.quotes.first?.text.count == AppQuote.maxLength)
        #expect(long.quotes.first?.text.hasSuffix("…") == true)
    }

    /// The same text the dashboard sends for the same comment (pr #3305).
    @Test func itIsSentAheadOfTheTextAsABlockQuoteThatLinksItsPage() {
        let fromApp = CommentDraft(quotes: [.init(messageId: "", text: "Chats\n\n12 this week", author: "app", name: "Mirror")], note: "why so few?", app: mirror)
        let onMessage = CommentDraft(quotes: [.init(messageId: "m1", text: "Fly to Lisbon.", author: "agent")], note: "")
        let sent = AppQuote.fold(text: "and compare with last week", comments: [fromApp, onMessage])
        #expect(sent.text == [
            "> Chats\n>\n> 12 this week\n> — [Mirror · weekly](</apps/mirror/weekly?week=48>)",
            "why so few?",
            "and compare with last week",
        ].joined(separator: "\n\n"))
        #expect(sent.comments == [onMessage])
        // A send without one is left as it is.
        #expect(AppQuote.fold(text: "hi", comments: [onMessage]).text == "hi")
    }

    @Test func theLinkKeepsItsBracketsAndSpacesFromBreakingTheMarkdown() {
        let odd = CommentDraft.App(appId: "notes", name: "My [notes]", page: "/apps/notes/a b<c>")
        let comment = CommentDraft(quotes: [.init(messageId: "", text: "x", author: "app")], note: "", app: odd)
        #expect(AppQuote.fold(text: "", comments: [comment]).text == #"> x"# + "\n" + #"> — [My \[notes\] · a b<c>](</apps/notes/a%20b%3Cc%3E>)"#)
    }

    @Test func theSendCarriesTheQuoteInItsTextAndNoCommentForIt() async {
        let backend = FakeBackend()
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: backend)
        store.start()
        for _ in 0..<50 where !store.loaded { try? await Task.sleep(for: .milliseconds(10)) }
        let fromApp = CommentDraft(quotes: [.init(messageId: "", text: "12 this week", author: "app", name: "Mirror")], note: "", app: mirror)
        // A message of an app's comment alone is a message too.
        #expect(store.send("", fromComposer: true, comments: [fromApp]))
        await settle()
        #expect(backend.sentComments == [[]])
        #expect(backend.calls.contains("send chat-1 > 12 this week\n> — [Mirror · weekly](</apps/mirror/weekly?week=48>)"))
    }

    /// A comment from an app goes as text, so the most comments a message
    /// takes never turns one away.
    @Test func aChatFullOfCommentsStillTakesOneFromAnApp() {
        let store = TranscriptStore(sessionId: "chat-1", kind: .concierge, backend: FakeBackend())
        let full = (0..<CommentDraft.maxComments).map { CommentDraft(quotes: [.init(messageId: "m\($0)", text: "line \($0)", author: "agent")], note: "") }
        let fromApp = CommentDraft(quotes: [.init(messageId: "", text: "12 this week", author: "app", name: "Mirror")], note: "why?", app: mirror)
        store.setComments(full + [fromApp])
        #expect(store.comments.count == CommentDraft.maxComments + 1)

        store.setComments(full)
        store.saveComment(fromApp)
        #expect(store.comments.last == fromApp)
        // One more on a message is still past the most.
        store.saveComment(CommentDraft(quotes: [.init(messageId: "m10", text: "one more", author: "agent")], note: ""))
        #expect(store.comments.count == CommentDraft.maxComments + 1)

        let split = CommentDraft.fitting(full + [fromApp] + full.prefix(1))
        #expect(split.taken == full + [fromApp])
        #expect(split.rest == Array(full.prefix(1)))
    }

    @Test func theChipAndTheCardNameTheApp() {
        let comment = CommentDraft(quotes: [.init(messageId: "", text: "12 this week", author: "app", name: "Mirror")], note: "", app: mirror)
        #expect(CommentCopy.chip(comment) == "Mirror · 12 this week")
        #expect(CommentCopy.chip(CommentDraft(quotes: comment.quotes, note: " why? ", app: mirror)) == "Mirror · why?")
        #expect(CommentCopy.quoteLine(comment.part.quotes[0]) == "Mirror · 12 this week")
    }

    @Test func aDraftFromBeforeAppCommentsStillReads() throws {
        let old = #"{"id":"6F9619FF-8B86-D011-B42D-00C04FC964FF","quotes":[{"messageId":"a1","text":"the hotel"}],"note":"Cheaper?"}"#
        let comment = try JSONDecoder().decode(CommentDraft.self, from: Data(old.utf8))
        #expect(comment.app == nil && comment.note == "Cheaper?")
    }

    @Test func theMenuOffersAskRomeOnlyForASelectionWhereTheSheetTakesComments() {
        let view = AskRomeWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let copy = UICommand(title: "Copy", action: #selector(UIResponderStandardEditActions.copy(_:)))
        let paste = UICommand(title: "Paste", action: #selector(UIResponderStandardEditActions.paste(_:)))
        let withCopy = UIMenu(children: [copy])
        let caretOnly = UIMenu(children: [paste])
        // Nothing to do with it: WebKit's menu alone.
        view.selectedText = "12 this week"
        #expect(!view.offersAskRome(editMenu: withCopy))
        #expect(view.askRomeItem() == nil)

        view.onAskRome = { _, _ in }
        #expect(view.askRomeItem()?.title == CommentCopy.askRome)
        // Without WebKit's edit group, no item, so nothing else moves.
        #expect(!view.offersAskRome(editMenu: nil))
        // Selected, as the script told.
        #expect(view.offersAskRome(editMenu: caretOnly))
        // Nothing told yet: WebKit's Copy says text is selected, once the
        // page's script is known to run.
        view.selectedText = "  \n"
        #expect(!view.offersAskRome(editMenu: withCopy))
        view.scriptTold = true
        #expect(view.offersAskRome(editMenu: withCopy))
        // A caret alone: no item.
        #expect(!view.offersAskRome(editMenu: caretOnly))
    }
}
