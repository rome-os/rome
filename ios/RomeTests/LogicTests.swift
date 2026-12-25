import CoreGraphics
import Foundation
import Testing
import UIKit
@testable import Rome

@Suite struct LinkTargetTests {
    /// A link whose target has a space is a link, not raw Markdown.
    @Test func spacedTargetsBecomeLinks() {
        let line = MarkdownParser.inline("Open [the plan](/projects/my report.md).")
        #expect(String(line.characters) == "Open the plan.")
        #expect(line.runs.compactMap(\.link).map(\.relativeString) == ["/projects/my%20report.md"])
    }
}

@Suite struct ChatLinkTargetTests {
    /// A link's chat opens as a task chat or a topic chat by what the chat
    /// list says it is; another agent's chat is not opened in place.
    @Test func kindFromTheChatList() {
        let task = ChatSession(id: "t1", name: "Translate", agentName: ChatSession.conciergeAgent, triggerKind: ChatSession.taskChatTrigger)
        let topic = ChatSession(id: "c1", name: "Trip", agentName: ChatSession.conciergeAgent)
        let other = ChatSession(id: "o1", name: "Coder", agentName: "coding:dev")
        #expect(Workspace.chatLinkTarget(task) == .taskChat("t1", title: "Translate"))
        #expect(Workspace.chatLinkTarget(topic) == .topic("c1"))
        #expect(Workspace.chatLinkTarget(other) == nil)
    }

    /// The server's kind wins over the chat's agent and trigger: another
    /// person's main chat opens as a Concierge chat, and an archived topic
    /// chat reads as one whatever agent the row names.
    @Test func kindFromTheServer() {
        let othersMain = ChatSession(id: "concierge-v-1", name: "Main chat", agentName: ChatSession.conciergeAgent, kind: "main")
        let archived = ChatSession(id: "c2", name: "Old trip", agentName: "concierge", kind: "topic", archivedAt: "2026-12-01T00:00:00.000Z")
        let visitor = ChatSession(id: "v1", name: "Visitor", agentName: "core:app-visitor", kind: "visitor")
        #expect(Workspace.chatLinkTarget(othersMain) == .topic("concierge-v-1"))
        #expect(archived.isArchivedTopicChat)
        #expect(Workspace.chatLinkTarget(visitor) == nil)
    }
}

@Suite struct MarkdownTests {
    // A chat card's Markdown opens and loads nothing.
    @Test func textOnlyDropsLinksAndImages() {
        let blocks = MarkdownParser.withoutImages(MarkdownParser.parse("""
        Read [the CDC](https://cdc.gov).

        ![a chart](https://example.com/a.png)

        ![](https://example.com/b.png)
        """))
        #expect(blocks == [.paragraph("Read [the CDC](https://cdc.gov)."), .paragraph("a chart")])
        let line = MarkdownParser.inline("Read [the CDC](https://cdc.gov).", linksAsText: true)
        #expect(String(line.characters) == "Read the CDC.")
        #expect(line.runs.allSatisfy { $0.link == nil })
    }

    @Test func parsesBlocks() {
        let blocks = MarkdownParser.parse("""
        # Title

        Para one
        line two

        - a
        - b

        1. x
        2. y

        > quoted

        ```swift
        let a = 1
        ```
        ---
        """)
        #expect(blocks == [
            .heading(level: 1, text: "Title"),
            .paragraph("Para one\nline two"),
            .list(ordered: false, start: 1, items: ["a", "b"]),
            .list(ordered: true, start: 1, items: ["x", "y"]),
            .quote("quoted"),
            .code(language: "swift", text: "let a = 1"),
            .rule,
        ])
    }

    @Test func aNestedBulletSitsUnderItsItem() {
        let blocks = MarkdownParser.parse("""
        - a
          - a1
          - a2
        - b
        """)
        #expect(blocks == [
            .list(ordered: false, start: 1, items: [
                ListItem(text: "a", children: [.list(ordered: false, start: 1, items: ["a1", "a2"])]),
                "b",
            ]),
        ])
    }

    @Test func listsNestThreeLevelsAndStepBackOut() {
        let blocks = MarkdownParser.parse("""
        - a
            - b
                - c
            - d
        - e
        """)
        let c = ListItem(text: "b", children: [.list(ordered: false, start: 1, items: ["c"])])
        #expect(blocks == [
            .list(ordered: false, start: 1, items: [
                ListItem(text: "a", children: [.list(ordered: false, start: 1, items: [c, "d"])]),
                "e",
            ]),
        ])
    }

    @Test func orderedAndBulletListsNestInEachOther() {
        let blocks = MarkdownParser.parse("""
        1. Pack
           - passport
           - charger
        2. Leave
           3. taxi
           4. train
        """)
        #expect(blocks == [
            .list(ordered: true, start: 1, items: [
                ListItem(text: "Pack", children: [.list(ordered: false, start: 1, items: ["passport", "charger"])]),
                ListItem(text: "Leave", children: [.list(ordered: true, start: 3, items: ["taxi", "train"])]),
            ]),
        ])
    }

    @Test func aTabNestsAnItem() {
        #expect(MarkdownParser.parse("- a\n\t- b") == [
            .list(ordered: false, start: 1, items: [ListItem(text: "a", children: [.list(ordered: false, start: 1, items: ["b"])])]),
        ])
    }

    @Test func theOtherMarkerUnderAnItemStartsASecondNestedList() {
        let blocks = MarkdownParser.parse("""
        - a
          - b
          1. c
        """)
        #expect(blocks == [
            .list(ordered: false, start: 1, items: [
                ListItem(text: "a", children: [
                    .list(ordered: false, start: 1, items: ["b"]),
                    .list(ordered: true, start: 1, items: ["c"]),
                ]),
            ]),
        ])
    }

    @Test func aContinuationJoinsTheInnermostItem() {
        let blocks = MarkdownParser.parse("""
        - a
          - b
            more
        - c
        """)
        #expect(blocks == [
            .list(ordered: false, start: 1, items: [
                ListItem(text: "a", children: [.list(ordered: false, start: 1, items: ["b more"])]),
                "c",
            ]),
        ])
    }

    @Test func aListThatStartsIndentedStaysOneLevel() {
        #expect(MarkdownParser.parse("  - a\n  - b") == [.list(ordered: false, start: 1, items: ["a", "b"])])
    }

    @Test func blankLinesBetweenItemsKeepTheListAndItsNesting() {
        #expect(MarkdownParser.parse("- a\n\n  - b\n\n- c\n\nAfter") == [
            .list(ordered: false, start: 1, items: [ListItem(text: "a", children: [.list(ordered: false, start: 1, items: ["b"])]), "c"]),
            .paragraph("After"),
        ])
    }

    @Test func aCommentLineShowsNothingAndSeparatesBlocks() {
        let blocks = MarkdownParser.parse("""
        Details.
        <!-- rome:conclusion -->
        Found 3 flights. Which one?
        <!-- /rome:conclusion -->
        """)
        #expect(blocks == [.paragraph("Details."), .paragraph("Found 3 flights. Which one?")])
    }

    @Test func theConclusionMarkersShowNothingAndTheirLineKeepsTheRest() {
        #expect(MarkdownParser.parse("<!-- rome:conclusion -->Done.<!-- /rome:conclusion -->") == [.paragraph("Done.")])
        #expect(MarkdownParser.parse("<!--rome:conclusion-->Done.") == [.paragraph("Done.")])
        #expect(MarkdownParser.parse("<!--  /rome:conclusion  -->") == [])
    }

    @Test func otherCommentsStayAsTheyAre() {
        #expect(MarkdownParser.parse("Keep <!-- keep --> this.") == [.paragraph("Keep <!-- keep --> this.")])
        #expect(MarkdownParser.parse("Use `<!-- keep -->` here.") == [.paragraph("Use `<!-- keep -->` here.")])
        #expect(MarkdownParser.parse("<!-- keep -->") == [.paragraph("<!-- keep -->")])
    }

    @Test func aMarkerInsideACodeBlockStaysLiteral() {
        #expect(MarkdownParser.parse("```\n<!-- rome:conclusion -->\n```") == [.code(language: nil, text: "<!-- rome:conclusion -->")])
    }

    @Test func unterminatedCodeStillRenders() {
        #expect(MarkdownParser.parse("```\nabc") == [.code(language: nil, text: "abc")])
    }

    @Test func plainDropsMarks() {
        #expect(MarkdownParser.plain("**bold** and `code`") == "bold and code")
    }

    @Test func aTableReadsItsAlignmentsAndRows() {
        let blocks = MarkdownParser.parse("""
        Prices:

        | Model | Price | Hours |
        | :--- | ---: | :---: |
        | **Sony** | ¥2,499 | 30 |
        | [Bose](https://bose.com) | `¥2,299` |
        | Max | ¥3,999 | 20 | extra |

        After.
        """)
        #expect(blocks == [
            .paragraph("Prices:"),
            .table(header: ["Model", "Price", "Hours"], alignments: [.leading, .trailing, .center], rows: [
                ["**Sony**", "¥2,499", "30"],
                // A short row is padded, a long one cut, to the header's width.
                ["[Bose](https://bose.com)", "`¥2,299`", ""],
                ["Max", "¥3,999", "20"],
            ]),
            .paragraph("After."),
        ])
        // Cells keep their inline marks.
        #expect(String(MarkdownParser.inline("**Sony**").characters) == "Sony")
    }

    @Test func aTableWithoutOuterPipesAndWithEscapedPipes() {
        #expect(MarkdownParser.parse("a | b\n--- | ---\nx \\| y | z") == [
            .table(header: ["a", "b"], alignments: [.leading, .leading], rows: [["x | y", "z"]]),
        ])
        #expect(MarkdownParser.tableCells(#"| a \| b | c |"#) == ["a | b", "c"])
    }

    @Test func pipesWithoutADelimiterRowStayText() {
        // No delimiter row: a paragraph.
        #expect(MarkdownParser.parse("| a | b |\n| c | d |") == [.paragraph("| a | b |\n| c | d |")])
        // A delimiter row with another number of cells than the header.
        #expect(MarkdownParser.parse("| a | b |\n| --- |") == [.paragraph("| a | b |\n| --- |")])
        // A rule is still a rule.
        #expect(MarkdownParser.parse("a\n\n---\n\nb") == [.paragraph("a"), .rule, .paragraph("b")])
        #expect(MarkdownParser.delimiterRow("|:-:|-x-|") == nil)
    }

    @Test func aTableRowIsSpokenWithItsHeaders() {
        #expect(MarkdownTable.spoken(["**Sony**", "¥2,499"], header: ["Model", "Price"]) == "Model: Sony, Price: ¥2,499")
    }

    /// The ranges with an intent, as plain strings.
    private func spans(_ text: String, _ intent: InlinePresentationIntent) -> [String] {
        let result = MarkdownParser.inline(text)
        return result.runs.compactMap { run in
            run.inlinePresentationIntent?.contains(intent) == true ? String(result[run.range].characters) : nil
        }
    }

    @Test func boldClosesAfterCJKPunctuation() {
        let text = "**今晚要注意保暖、防霜冻。**渭南市…"
        #expect(String(MarkdownParser.inline(text).characters) == "今晚要注意保暖、防霜冻。渭南市…")
        #expect(spans(text, .stronglyEmphasized) == ["今晚要注意保暖、防霜冻。"])
    }

    @Test func boldOpensBeforeCJKPunctuation() {
        let text = "明天：**「降温」**提醒"
        #expect(String(MarkdownParser.inline(text).characters) == "明天：「降温」提醒")
        #expect(spans(text, .stronglyEmphasized) == ["「降温」"])
    }

    @Test func italicAndBoldItalicBesideCJK() {
        #expect(spans("注意*保暖。*今晚", .emphasized) == ["保暖。"])
        let both = MarkdownParser.inline("***防霜冻。***渭南")
        #expect(String(both.characters) == "防霜冻。渭南")
        #expect(both.runs.first?.inlinePresentationIntent?.isSuperset(of: [.stronglyEmphasized, .emphasized]) == true)
    }

    @Test func cjkBoldKeepsCodeAndLinks() {
        let result = MarkdownParser.inline("**提醒。**看 `a*b` 和 [链接](https://example.com)")
        #expect(String(result.characters) == "提醒。看 a*b 和 链接")
        #expect(result.runs.contains { $0.link != nil })
    }

    /// Asterisks in a link's destination, an autolink or a bare URL are the
    /// URL's, never emphasis.
    @Test func cjkBoldLeavesURLsAlone() {
        let link = MarkdownParser.inline("**中文。** [link](https://example.com/a*b*c)")
        #expect(String(link.characters) == "中文。 link")
        #expect(link.runs.contains { $0.link?.absoluteString == "https://example.com/a*b*c" })
        #expect(spans("**中文。** [link](https://example.com/a*b*c)", .stronglyEmphasized) == ["中文。"])
        let bare = MarkdownParser.inline("**看这里。**https://example.com/x*y*z 好")
        #expect(String(bare.characters).contains("https://example.com/x*y*z"))
        let auto = MarkdownParser.inline("**看这里。**<https://example.com/x*y*z>")
        #expect(String(auto.characters).contains("x*y*z"))
        // A Latin pair beside a CJK one is left to the parser as it is.
        #expect(spans("**粗体。**和 *italic* 字", .emphasized) == ["italic"])
    }

    @Test func latinEmphasisUnchanged() {
        #expect(spans("Some **bold** and *italic* text", .stronglyEmphasized) == ["bold"])
        #expect(spans("Some **bold** and *italic* text", .emphasized) == ["italic"])
        #expect(String(MarkdownParser.inline("2 * 3 * 4 and a**b").characters) == "2 * 3 * 4 and a**b")
        #expect(String(MarkdownParser.inline("**bold**word").characters) == "boldword")
    }
}

@Suite struct AuthTests {
    let issuer = URL(string: "https://romeos.cc")!

    @Test func acceptsAMatchingCallback() throws {
        let url = URL(string: "cc.romeos.mobile:/oauth/callback?code=abc&state=s1&iss=https://romeos.cc")!
        #expect(try CloudAuth.code(from: url, state: "s1", issuer: issuer) == "abc")
    }

    @Test func rejectsWrongStateIssuerOrError() {
        #expect(throws: AuthError.self) {
            try CloudAuth.code(from: URL(string: "cc.romeos.mobile:/oauth/callback?code=abc&state=other&iss=https://romeos.cc")!, state: "s1", issuer: issuer)
        }
        #expect(throws: AuthError.self) {
            try CloudAuth.code(from: URL(string: "cc.romeos.mobile:/oauth/callback?code=abc&state=s1&iss=https://evil.example")!, state: "s1", issuer: issuer)
        }
        #expect(throws: AuthError.self) {
            try CloudAuth.code(from: URL(string: "cc.romeos.mobile:/oauth/callback?error=access_denied&state=s1&iss=https://romeos.cc")!, state: "s1", issuer: issuer)
        }
        #expect(throws: AuthError.self) {
            try CloudAuth.code(from: URL(string: "evil:/oauth/callback?code=abc&state=s1&iss=https://romeos.cc")!, state: "s1", issuer: issuer)
        }
    }

    @Test func base64URLHasNoPadding() {
        #expect(CloudAuth.base64URL(Data([0xFB, 0xFF])) == "-_8")
    }

    @Test func approvalStatusFollowsTheRecord() {
        #expect(ApprovalStatus.derive(stored: "pending", record: nil) == .pending)
        #expect(ApprovalStatus.derive(stored: "pending", record: ApprovalRecord(id: "a", status: "approved", executionState: "running")) == .executing)
        #expect(ApprovalStatus.derive(stored: "pending", record: ApprovalRecord(id: "a", status: "approved", executionState: "succeeded")) == .executed)
        #expect(ApprovalStatus.derive(stored: "pending", record: ApprovalRecord(id: "a", status: "rejected")) == .rejected)
    }

    @Test func toolCallsReadRunsAndBlocks() {
        let segments: [JSONValue] = [
            .object(["kind": .string("run"), "blocks": .array([
                .object(["type": .string("tool_use"), "tool": .string("mcp__app__web_fetch"), "id": .string("1"), "input": .object(["url": .string("https://a")])]),
                .object(["type": .string("tool_result"), "tool": .string("web_fetch")]),
            ])]),
            .object(["kind": .string("block"), "block": .object(["type": .string("tool_use"), "tool": .string("Bash"), "input": .object(["command": .string("ls\n-la")])])]),
        ]
        let calls = ToolCallExtractor.calls(in: segments)
        #expect(calls.map(\.name) == ["web_fetch", "Bash"])
        #expect(calls.map(\.detail) == ["https://a", "ls -la"])
    }
}

/// A backend that answers nothing, for stores under test.
@MainActor
final class StubBackend: RomeBackend {
    final class Events: LiveEventSource {
        func subscribe(_ topic: String, _ handler: @escaping @MainActor (LiveEvent) -> Void) -> UUID { UUID() }
        func unsubscribe(_ token: UUID) {}
        func pause() {}
        func resume() {}
    }

    let displayOrigin = "stub"
    let events: LiveEventSource = Events()
    func conciergeSession() async throws -> ConciergeSessionInfo { .init(id: "concierge", unread: 0) }
    func conciergeChats() async throws -> [ConciergeChat] { [] }
    func startTopicChat() async throws -> ConciergeChat { throw APIError.network }
    func archiveChat(_ id: String) async throws {}
    func deleteChat(_ id: String) async throws {}
    func messages(sessionId: String, before: String?, limit: Int) async throws -> MessagePage { .init(messages: []) }
    func send(sessionId: String, text: String, files: [OutgoingFile], inputId: String, priority: InputPriority) async throws -> CreatedTurn { .init() }
    func asset(path: String) async throws -> Data { throw APIError.notFound }
    func apiFile(path: String, query: String?) async throws -> Data { throw APIError.notFound }
    var origin: URL? { nil }
    func answerWidget(widgetId: String, name: String, context: JSONValue) async throws -> WidgetEventReply { WidgetEventReply() }
    func markRead(sessionId: String) async {}
    func sessions() async throws -> [ChatSession] { [] }
    func activeTurns(sessionId: String) async throws -> [ActiveTurn] { [] }
    func interrupt(turnId: String) async throws {}
    func approval(id: String) async throws -> ApprovalRecord { .init(id: id, status: "pending") }
    func resolveApproval(id: String, approve: Bool) async throws {}
    func toolCalls(traceMessageId: String) async throws -> [ToolCall] { [] }
    func aiTools() async throws -> AIToolsStatus { .init() }
    func setConciergeEnabled(_ enabled: Bool) async throws {}
    func search(_ query: String) async throws -> [SearchHit] { [] }
    func me() async throws -> AccountIdentity? { nil }
    func sendFeedback(_ text: String) async throws {}
    func upgradeCheck() async throws -> UpgradeCheck { throw APIError.network }
    /// What `voiceConversationInfo` answers, or the error it throws.
    var conversationInfo: VoiceConversationInfo?
    var conversationError: APIError?
    func voiceConversationInfo() async throws -> VoiceConversationInfo? {
        if let conversationError { throw conversationError }
        return conversationInfo
    }
    func startUpgrade(target: String) async throws -> UpgradeStarted { throw APIError.network }
    func buildInfo() async throws -> BuildInfo { throw APIError.network }
}

@Suite struct AppLanguageTests {
    /// Named in its own language, from what iOS resolved for the app.
    @Test func namesTheResolvedLanguage() {
        #expect(AppLanguage.name("zh-Hans") == "简体中文")
        #expect(AppLanguage.name("en") == "English")
        #expect(AppLanguage.name(nil) == "English")
    }
}

@MainActor
@Suite struct LanguageSyncTests {
    private func defaults() -> UserDefaults {
        let name = "language-sync-\(UUID().uuidString)"
        return UserDefaults(suiteName: name)!
    }

    @Test func mapsToTheDashboardsCodes() {
        #expect(LanguageSync.code("zh-Hans") == "zh-CN")
        #expect(LanguageSync.code("en") == "en")
        #expect(LanguageSync.code(nil) == "en")
    }

    /// A first run or a new instance only remembers: it never overwrites a
    /// choice made on another device.
    @Test func theFirstSightDoesNotWrite() async {
        let sync = LanguageSync(defaults: defaults())
        var writes: [String] = []
        await sync.check(host: "a", current: "zh-CN", isGuardian: { true }) { writes.append($0) }
        #expect(writes.isEmpty)
    }

    @Test func aChangeWritesOnceAndNoChangeDoesNot() async {
        let sync = LanguageSync(defaults: defaults())
        var writes: [String] = []
        await sync.check(host: "a", current: "en", isGuardian: { true }) { writes.append($0) }
        await sync.check(host: "a", current: "en", isGuardian: { true }) { writes.append($0) }
        #expect(writes.isEmpty)
        await sync.check(host: "a", current: "zh-CN", isGuardian: { true }) { writes.append($0) }
        await sync.check(host: "a", current: "zh-CN", isGuardian: { true }) { writes.append($0) }
        #expect(writes == ["zh-CN"])
        // Each instance remembers its own.
        await sync.check(host: "b", current: "zh-CN", isGuardian: { true }) { writes.append($0) }
        #expect(writes == ["zh-CN"])
    }

    @Test func aFailedWriteIsTriedAgain() async {
        let sync = LanguageSync(defaults: defaults())
        var attempts = 0
        await sync.check(host: "a", current: "en", isGuardian: { true }) { _ in }
        await sync.check(host: "a", current: "zh-CN", isGuardian: { true }) { _ in
            attempts += 1
            throw APIError.network
        }
        var writes: [String] = []
        await sync.check(host: "a", current: "zh-CN", isGuardian: { true }) { writes.append($0) }
        #expect(attempts == 1)
        #expect(writes == ["zh-CN"])
    }

    @Test func aVisitorNeverWrites() async {
        let sync = LanguageSync(defaults: defaults())
        var writes: [String] = []
        await sync.check(host: "a", current: "en", isGuardian: { false }) { writes.append($0) }
        await sync.check(host: "a", current: "zh-CN", isGuardian: { false }) { writes.append($0) }
        #expect(writes.isEmpty)
    }
}

@Suite struct AppLinksTests {
    private let origin = URL(string: "https://me.romeos.cc")!

    /// Only what the guardian made or installed: as the web splits them.
    @Test func leavesOutBuiltinAndHiddenApps() {
        let apps = [
            InstalledApp(id: "habits", origin: "local"),
            InstalledApp(id: "packing", origin: "appstore"),
            InstalledApp(id: "browser-automation", origin: "builtin"),
            InstalledApp(id: "quiet", origin: "local", hideInLauncher: true),
            InstalledApp(id: "user-skills", origin: "local"),
            InstalledApp(id: "unknown"),
        ]
        #expect(AppLinks.mine(apps).map(\.id) == ["habits", "packing"])
    }

    /// The server's `isInLauncher` wins over the rule kept for an older server.
    @Test func followsTheServersLauncherAnswer() {
        let apps = [
            InstalledApp(id: "habits", origin: "local", isInLauncher: false),
            InstalledApp(id: "user-skills", origin: "local", isInLauncher: true),
        ]
        #expect(AppLinks.mine(apps).map(\.id) == ["user-skills"])
    }

    @Test func buildsTheFullScreenURL() {
        #expect(AppLinks.fullURL(origin: origin, app: InstalledApp(id: "habits", fullHref: "/full/apps/habits"))?.absoluteString == "https://me.romeos.cc/full/apps/habits")
        // Without a href, built as the server builds it.
        #expect(AppLinks.fullURL(origin: origin, app: InstalledApp(id: "my app"))?.absoluteString == "https://me.romeos.cc/full/apps/my%20app")
        // A href that is not a path never sends the view elsewhere.
        #expect(AppLinks.fullURL(origin: origin, app: InstalledApp(id: "x", fullHref: "https://evil.example/x"))?.host() == "me.romeos.cc")
    }

    /// Open in Safari opens the page the sheet shows, not the app's first page.
    @Test func openInSafariOpensThePageShown() {
        let app = InstalledApp(id: "habits", fullHref: "/full/apps/habits")
        let detail = URL(string: "https://me.romeos.cc/full/apps/habits/week/12")!
        let moved = URL(string: "https://me.romeos.cc/full/apps/habits/settings")!
        // Opened at a detail page, before the view reports where it is.
        #expect(AppWebScreen.safariURL(shown: nil, page: nil, start: detail, web: origin, app: app) == detail)
        // The app moved on within itself: that page.
        #expect(AppWebScreen.safariURL(shown: moved, page: nil, start: detail, web: origin, app: app) == moved)
        // Opened at its first page: the app.
        #expect(AppWebScreen.safariURL(shown: nil, page: nil, start: nil, web: origin, app: app)?.absoluteString == "https://me.romeos.cc/full/apps/habits")
    }

    /// The session goes to the instance alone; every other site opens in Safari.
    @Test func onlyTheInstanceStaysInTheWebView() {
        #expect(AppLinks.staysInApp(URL(string: "https://me.romeos.cc/full/apps/x/page")!, origin: origin))
        #expect(AppLinks.staysInApp(URL(string: "https://ME.romeos.cc:443/api/apps")!, origin: origin))
        #expect(!AppLinks.staysInApp(URL(string: "https://other.romeos.cc/")!, origin: origin))
        #expect(!AppLinks.staysInApp(URL(string: "http://me.romeos.cc/")!, origin: origin))
        #expect(!AppLinks.staysInApp(URL(string: "https://me.romeos.cc:8443/")!, origin: origin))
        #expect(!AppLinks.staysInApp(URL(string: "mailto:a@b.c")!, origin: origin))
        #expect(AppLinks.staysInApp(URL(string: "about:blank")!, origin: origin))
    }

    @Test func theSessionCookieIsScopedToTheInstance() throws {
        let client = APIClient(origin: origin, token: { "t" })
        let cookie = try #require(client.sessionCookie())
        #expect(cookie.name == "rome_session" && cookie.value == "t")
        #expect(cookie.domain == "me.romeos.cc")
        #expect(cookie.path == "/")
        #expect(cookie.isSecure)
        #expect(APIClient(origin: origin, token: { nil }).sessionCookie() == nil)
    }

    @Test func eachIdeaIsAReadyPrompt() {
        #expect(AppIdea.habitTracker.prompt == "Make me an app: a habit tracker")
        #expect(AppIdea.packingList.prompt == "Make me an app: a trip packing list")
        #expect(AppIdea.readingLog.prompt == "Make me an app: a reading log")
    }

    @Test func thePageFollowsTheAppsLookAndLanguage() {
        #expect(AppWebView.themeValue(.automatic) == "system")
        #expect(AppWebView.themeValue(.dark) == "dark")
        let script = AppWebView.settingsScript(theme: "dark", language: "zh-CN")
        #expect(script.contains(#"localStorage.setItem("rome-theme", "dark")"#))
        #expect(script.contains(#"localStorage.setItem("rome.lang", "zh-CN")"#))
    }
}

@Suite struct PushPresentationTests {
    private func target(_ chat: String?, instance: String = "i1") -> PushTarget { PushTarget(instanceId: instance, chatId: chat) }

    /// The chat on screen has the reply already: no banner. Any other shows one.
    @Test func noBannerForTheChatOnScreen() {
        #expect(!PushPresentation.shows(target("topic-1"), visibleChat: "topic-1", instanceID: "i1", mainServerID: nil))
        #expect(PushPresentation.shows(target("topic-2"), visibleChat: "topic-1", instanceID: "i1", mainServerID: nil))
        // Nothing on screen (a sheet, the drawer): it shows.
        #expect(PushPresentation.shows(target("topic-1"), visibleChat: nil, instanceID: "i1", mainServerID: nil))
        // Another instance's push always shows.
        #expect(PushPresentation.shows(target("topic-1", instance: "i2"), visibleChat: "topic-1", instanceID: "i1", mainServerID: nil))
    }

    /// The server names the main chat by its own id; the app by `concierge`.
    @Test func theMainChatMatchesByEitherName() {
        #expect(!PushPresentation.shows(target("c-42"), visibleChat: conciergeChatID, instanceID: "i1", mainServerID: "c-42"))
        #expect(!PushPresentation.shows(target(nil), visibleChat: conciergeChatID, instanceID: "i1", mainServerID: "c-42"))
        #expect(PushPresentation.shows(target("c-42"), visibleChat: "topic-1", instanceID: "i1", mainServerID: "c-42"))
    }

    @Test func openingAChatClearsOnlyItsOwn() {
        let reply: [AnyHashable: Any] = ["rome": ["instanceId": "i1", "chatId": "topic-1"]]
        let other: [AnyHashable: Any] = ["rome": ["instanceId": "i1", "chatId": "topic-2"]]
        let elsewhere: [AnyHashable: Any] = ["rome": ["instanceId": "i2", "chatId": "topic-1"]]
        #expect(PushPresentation.belongs(reply, to: "topic-1", instanceID: "i1", mainServerID: nil))
        #expect(!PushPresentation.belongs(other, to: "topic-1", instanceID: "i1", mainServerID: nil))
        #expect(!PushPresentation.belongs(elsewhere, to: "topic-1", instanceID: "i1", mainServerID: nil))
        #expect(!PushPresentation.belongs([:], to: "topic-1", instanceID: "i1", mainServerID: nil))
    }

    /// The server counts only the phone's socket as watching, by this header.
    @Test func theSocketSaysItIsThePhone() {
        let request = APIClient(origin: URL(string: "https://me.romeos.cc")!, token: { "t" }).socketRequest("/ws/events")
        #expect(request.value(forHTTPHeaderField: "x-rome-client") == "phone")
    }

    @Test func theGateKnowsWhenTheAppIsAway() {
        var gate = ForegroundGate()
        #expect(!gate.isInBackground)
        gate.enteredBackground(at: .now)
        #expect(gate.isInBackground)
        _ = gate.becameActive(at: .now)
        #expect(!gate.isInBackground)
    }
}

/// The chat on screen, which Chat's read marks, the server's watch and push
/// banners all go by.
@MainActor
@Suite struct VisibleChatTests {
    @Test func aCoveringSheetHidesTheChat() {
        #expect(MainShell.visibleChat(section: .chat, path: [], covered: false) == conciergeChatID)
        // An instance page's sheet over Chat: nothing reads as seen.
        // Fails before the change, which marked Chat read under the sheet.
        #expect(MainShell.visibleChat(section: .chat, path: [], covered: true) == nil)
        #expect(MainShell.visibleChat(section: .topic("t1"), path: [], covered: false) == "t1")
        #expect(MainShell.visibleChat(section: .chat, path: [.taskChat(chatId: "c-1", title: "T")], covered: false) == "c-1")
        #expect(MainShell.visibleChat(section: .apps, path: [], covered: false) == nil)
    }

    /// Over everything, the Agent page shows no chat of its own; a task chat
    /// pushed inside it is the one on screen until a sheet covers it.
    @Test func aTaskChatInsideTheAgentPageIsOnScreen() {
        #expect(MainShell.visibleChat(pushed: [], covered: false) == nil)
        #expect(MainShell.visibleChat(pushed: [.taskChat(chatId: "c-1", title: "T")], covered: false) == "c-1")
        #expect(MainShell.visibleChat(pushed: [.taskChat(chatId: "c-1", title: "T")], covered: true) == nil)
    }

    /// An app's sheet shows no chat until its chat button pushes the app
    /// main chat over the app; a task chat opened from it is then in front.
    @Test func anAppChatInsideTheAppsSheetIsOnScreen() {
        #expect(MainShell.visibleChat(pushed: [], covered: false) == nil)
        #expect(MainShell.visibleChat(pushed: [.appChat(chatId: "app-main-weather")], covered: false) == "app-main-weather")
        #expect(MainShell.visibleChat(pushed: [.appChat(chatId: "app-main-weather"), .taskChat(chatId: "c-1", title: "T")], covered: false) == "c-1")
        // A page of the instance or Settings over it: nothing reads as seen.
        #expect(MainShell.visibleChat(pushed: [.appChat(chatId: "app-main-weather")], covered: true) == nil)
    }
}

@Suite struct ChatWatchTests {
    /// The watch follows the chat on screen: one chat at a time, none under a sheet.
    @Test func followsTheChatOnScreen() {
        var watch = ChatWatch()
        #expect(watch.move(to: "topic-b").map(\.topic) == ["chat.watch:topic-b"])
        #expect(watch.move(to: "topic-b").isEmpty)
        let moved = watch.move(to: "c-42")
        #expect(moved.map(\.type) == ["unsubscribe", "subscribe"])
        #expect(moved.map(\.topic) == ["chat.watch:topic-b", "chat.watch:c-42"])
        #expect(watch.topic == "chat.watch:c-42")
        #expect(watch.move(to: nil).map(\.topic) == ["chat.watch:c-42"])
        #expect(watch.topic == nil)
    }

    /// A new connection sends the watch before every data topic, so the
    /// server's cap on those never refuses it.
    @Test func connectsWithTheWatchFirst() {
        var watch = ChatWatch()
        let topics: Set<String> = (0..<40).reduce(into: []) { $0.insert(LiveTopic.chat("s-\($1)")) }
        #expect(watch.connecting(topics).count == 40)
        _ = watch.move(to: "c-42")
        let frames = watch.connecting(topics)
        #expect(frames.first == "chat.watch:c-42")
        #expect(frames.count == 41)
    }

    /// A view replaced by a new one leaves the new one's chat on screen.
    @Test func aReplacedViewKeepsTheNewViewsChat() {
        var screen = ScreenChat()
        let old = UUID(), new = UUID()
        screen.show("concierge", by: old)
        screen.show("concierge", by: new)
        screen.hide(by: old)
        #expect(screen.chat == "concierge")
        screen.hide(by: new)
        #expect(screen.chat == nil)
    }

    /// The main chat is watched by the server's own id once it is known.
    @Test func watchesTheMainChatByItsServerID() {
        #expect(PushPresentation.serverChat(conciergeChatID, mainServerID: "c-42") == "c-42")
        #expect(PushPresentation.serverChat(conciergeChatID, mainServerID: nil) == conciergeChatID)
        #expect(PushPresentation.serverChat("topic-b", mainServerID: "c-42") == "topic-b")
        #expect(PushPresentation.serverChat(nil, mainServerID: "c-42") == nil)
    }
}

@Suite struct AppTileTests {
    /// A name keeps its color on every launch, whatever its case.
    @Test func aNameKeepsItsColor() {
        #expect(AppTile.colorIndex(for: "Habit tracker") == AppTile.colorIndex(for: "Habit tracker"))
        #expect(AppTile.colorIndex(for: "Habit tracker") == AppTile.colorIndex(for: "habit TRACKER"))
        // Fixed values: a change to the hash would recolor every app.
        #expect(AppTile.colorIndex(for: "", count: 6) == 2_166_136_261 % 6)
        #expect(AppTile.colorIndex(for: "a", count: 6) == Int(((2_166_136_261 ^ 97) &* 16_777_619 as UInt32) % 6))
    }

    /// Apps spread over the palette rather than all taking one color.
    @Test func appsSpreadOverThePalette() {
        let names = ["记账本", "Recipes", "Workout plan", "家庭相册", "Plant care", "Budget", "单词卡片", "Meal planner", "Kyoto trip", "Movie night"]
        let indexes = names.map { AppTile.colorIndex(for: $0) }
        #expect(indexes.allSatisfy { (0..<Palette.appTiles.count).contains($0) })
        #expect(Set(indexes).count >= 4)
    }
}

@Suite struct ComposerPrefillTests {
    /// An empty composer takes the prompt as it is, the blank start's trailing space too.
    @Test func anEmptyComposerTakesThePrompt() {
        #expect(ComposerPrefill.merged(draft: "", prompt: "Make an app: ") == "Make an app: ")
        #expect(ComposerPrefill.merged(draft: "  \n", prompt: "Make me an app: a reading log") == "Make me an app: a reading log")
    }

    /// A draft is never overwritten: the prompt goes after it on a new line.
    @Test func aDraftStaysAndThePromptFollows() {
        #expect(ComposerPrefill.merged(draft: "Remind me at 6\n", prompt: "Make me an app: a habit tracker")
            == "Remind me at 6\nMake me an app: a habit tracker")
    }

    /// A second tap on the same idea does not add it again.
    @Test func aSecondTapAddsNothing() {
        let once = ComposerPrefill.merged(draft: "Hi", prompt: "Make an app: ")
        #expect(ComposerPrefill.merged(draft: once, prompt: "Make an app: ") == once)
    }

    /// The blank start comes first, before the three ideas, and each prompt is unsent text.
    @Test func theBlankStartComesFirst() {
        #expect(AppIdea.allCases.first == .own)
        #expect(AppIdea.allCases.count == 4)
        #expect(AppIdea.own.prompt.hasSuffix(" ") || AppIdea.own.prompt.hasSuffix("："))
    }
}

/// The widget's copy, written by the app: SVGs drawn, a changed icon
/// replaced and an unchanged one left alone, and nothing written by a
/// workspace that has been left or an account that has ended.
@MainActor
@Suite struct WidgetShelfTests {
    private final class Owner {}
    private let svg = Data(##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#d97757"/></svg>"##.utf8)
    private func png(_ color: UIColor) -> Data {
        UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
            color.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        }.pngData()!
    }
    private func shelf() -> WidgetShelf {
        WidgetShelf(store: AppShelfStore(root: FileManager.default.temporaryDirectory.appending(path: "rome-shelf-\(UUID().uuidString)", directoryHint: .isDirectory), suite: "rome-shelf-\(UUID().uuidString)"))
    }
    private func app(_ id: String, version: String = "1") -> InstalledApp {
        InstalledApp(id: id, iconUrl: "/api/apps/\(id)/icon", version: version)
    }

    /// Fails before the fix: an SVG icon was dropped and the widget drew a letter.
    @Test func anSVGIconIsDrawnForTheWidget() async {
        let backend = FakeBackend()
        backend.apiFiles = ["/apps/a/icon": svg]
        let shelf = shelf(), owner = Owner()
        defer { shelf.clear() }
        shelf.hand(to: owner, instanceId: "i")
        shelf.shelve([app("a")], instanceId: "i", backend: backend, account: .unchecked, by: owner)
        await shelf.iconsWritten()
        let written = try? Data(contentsOf: shelf.store!.iconURL("a"))
        #expect(written.flatMap(UIImage.init(data:)) != nil)
    }

    @Test func onlyANewOrMissingIconIsFetched() async {
        let backend = FakeBackend()
        backend.apiFiles = ["/apps/a/icon": png(.red)]
        let shelf = shelf(), owner = Owner()
        let store = shelf.store!
        defer { shelf.clear() }
        shelf.hand(to: owner, instanceId: "i")
        shelf.shelve([app("a")], instanceId: "i", backend: backend, account: .unchecked, by: owner)
        await shelf.iconsWritten()
        let first = try? Data(contentsOf: store.iconURL("a"))
        #expect(first != nil && backend.apiFileRequests.count == 1)
        // The same app again: its icon is kept, not fetched.
        shelf.shelve([app("a")], instanceId: "i", backend: backend, account: .unchecked, by: owner)
        await shelf.iconsWritten()
        #expect(backend.apiFileRequests.count == 1)
        // A new version brings a new icon, written over the old one.
        backend.apiFiles["/apps/a/icon"] = png(.blue)
        shelf.shelve([app("a", version: "2")], instanceId: "i", backend: backend, account: .unchecked, by: owner)
        await shelf.iconsWritten()
        let second = try? Data(contentsOf: store.iconURL("a"))
        #expect(backend.apiFileRequests.count == 2 && second != nil && second != first)
        // Gone from the group, the same list fills it in again.
        try? FileManager.default.removeItem(at: store.iconURL("a"))
        shelf.shelve([app("a", version: "2")], instanceId: "i", backend: backend, account: .unchecked, by: owner)
        await shelf.iconsWritten()
        #expect(store.hasIconFile("a"))
    }

    /// An icon fetch cut short by the next pass, or one that failed, is
    /// tried again: its new key is kept only once its file is written.
    /// Fails before the fix: the key was saved with the list.
    @Test(arguments: ["cancelled", "failed"])
    func anIconNotWrittenIsFetchedAgain(_ how: String) async {
        let backend = FakeBackend()
        backend.apiFiles = ["/apps/a/icon": png(.red)]
        let shelf = shelf(), owner = Owner()
        let store = shelf.store!
        defer { shelf.clear() }
        shelf.hand(to: owner, instanceId: "i")
        shelf.shelve([app("a")], instanceId: "i", backend: backend, account: .unchecked, by: owner)
        await shelf.iconsWritten()
        let first = try? Data(contentsOf: store.iconURL("a"))
        // Version 2 does not land: its fetch is cut short, or fails.
        if how == "cancelled" {
            backend.apiFiles["/apps/a/icon"] = png(.blue)
            backend.duringApiFile = { shelf.hand(to: owner, instanceId: "i") }
        } else {
            backend.apiFiles["/apps/a/icon"] = nil
        }
        shelf.shelve([app("a", version: "2")], instanceId: "i", backend: backend, account: .unchecked, by: owner)
        await shelf.iconsWritten()
        #expect((try? Data(contentsOf: store.iconURL("a"))) == first)
        // The next pass fetches it again and writes it.
        backend.duringApiFile = nil
        backend.apiFiles["/apps/a/icon"] = png(.blue)
        shelf.shelve([app("a", version: "2")], instanceId: "i", backend: backend, account: .unchecked, by: owner)
        await shelf.iconsWritten()
        let second = try? Data(contentsOf: store.iconURL("a"))
        #expect(second != nil && second != first)
    }

    /// A list from the workspace left behind, after a switch or a sign-out,
    /// writes nothing.
    @Test func aLateListIsDropped() {
        let backend = FakeBackend()
        let shelf = shelf(), old = Owner(), new = Owner()
        defer { shelf.clear() }
        shelf.hand(to: old, instanceId: "i1")
        shelf.hand(to: new, instanceId: "i2")
        shelf.shelve([app("a")], instanceId: "i2", backend: backend, account: .unchecked, by: new)
        shelf.shelve([app("old")], instanceId: "i1", backend: backend, account: .unchecked, by: old)
        #expect(shelf.store!.read()?.instanceId == "i2")
        #expect(shelf.store!.read()?.apps.map(\.id) == ["a"])

        shelf.clear()
        shelf.shelve([app("a")], instanceId: "i2", backend: backend, account: .unchecked, by: new)
        #expect(shelf.store!.read() == nil)

        // An account that has ended writes nothing either.
        let accounts = AccountGeneration()
        let stamp = accounts.stamp()
        accounts.end()
        shelf.hand(to: new, instanceId: "i2")
        shelf.shelve([app("a")], instanceId: "i2", backend: backend, account: stamp, by: new)
        #expect(shelf.store!.read() == nil)
    }

    /// An icon that arrives after a switch or a sign-out is not written.
    @Test(arguments: ["switch", "signOut"])
    func aLateIconIsDropped(_ leave: String) async {
        let backend = FakeBackend()
        backend.apiFiles = ["/apps/a/icon": png(.red)]
        let shelf = shelf(), owner = Owner()
        defer { shelf.clear() }
        shelf.hand(to: owner, instanceId: "i")
        backend.duringApiFile = {
            if leave == "switch" { shelf.hand(to: Owner(), instanceId: "other") } else { shelf.clear() }
        }
        shelf.shelve([app("a")], instanceId: "i", backend: backend, account: .unchecked, by: owner)
        await shelf.iconsWritten()
        #expect(!shelf.store!.hasIconFile("a"))
    }

    /// Sign-out forgets the apps opened last with the rest.
    @Test func clearingForgetsTheAppsOpenedLast() {
        let shelf = shelf(), owner = Owner()
        shelf.hand(to: owner, instanceId: "i")
        shelf.recordOpen(appId: "a", instanceId: "i")
        #expect(shelf.store!.recent(instanceId: "i") == ["a"])
        shelf.clear()
        #expect(shelf.store!.recent(instanceId: "i").isEmpty)
    }
}

@Suite struct WidgetSlotsTests {
    private static func app(_ id: String, opens: Bool = true) -> ShelfApp {
        ShelfApp(id: id, name: id.capitalized, opens: opens, hasIcon: false)
    }

    private static let list = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].map { app($0) }

    /// Picked apps first in their order, then the ones opened last, then the rest.
    @Test func pickedThenRecentThenTheRest() {
        #expect(WidgetSlots.choose(picked: ["c"], recent: ["e"], apps: Self.list).map(\.id) == ["c", "e", "a", "b"])
        #expect(WidgetSlots.choose(picked: ["c", "a"], recent: ["e", "b"], apps: Self.list).map(\.id) == ["c", "a", "e", "b"])
        // More picks than spots: the first four win.
        #expect(WidgetSlots.choose(picked: ["j", "i", "h", "g", "f"], recent: ["a"], apps: Self.list).map(\.id) == ["j", "i", "h", "g"])
    }

    /// Each app once, four at most, and only apps the list still has.
    @Test func dedupedCappedAndCurrent() {
        let chosen = WidgetSlots.choose(picked: ["b", "gone", "b"], recent: ["b", "a", "gone"], apps: Self.list)
        #expect(chosen.map(\.id) == ["b", "a", "c", "d"])
        #expect(WidgetSlots.small == 4)
        #expect(Set(chosen.map(\.id)).count == chosen.count)
        #expect(WidgetSlots.choose(picked: [], recent: [], apps: Array(Self.list.prefix(3))).map(\.id) == ["a", "b", "c"])
        #expect(WidgetSlots.choose(picked: ["a"], recent: [], apps: []).isEmpty)
    }

    @Test func shortcutsKeepPickedOrderAlongsideApps() {
        let chosen = WidgetSlots.choose(
            picked: [WidgetShortcut.chat.rawValue, "c", WidgetShortcut.apps.rawValue],
            recent: ["e", "a"], apps: Self.list
        )
        #expect(chosen == [.shortcut(.chat), .app(Self.app("c")), .shortcut(.apps), .app(Self.app("e"))])
    }

    @Test func shortcutsAndAppsAreDedupedAndCapped() {
        let picked = [WidgetShortcut.apps.rawValue, "b", WidgetShortcut.apps.rawValue, "gone", WidgetShortcut.chat.rawValue, "b", "c"]
        let chosen = WidgetSlots.choose(picked: picked, recent: ["b", "a"], apps: Self.list)
        #expect(chosen == [.shortcut(.apps), .app(Self.app("b")), .shortcut(.chat), .app(Self.app("c"))])
        #expect(WidgetSlots.choose(picked: picked, recent: ["a"], apps: Self.list, limit: 2) == [.shortcut(.apps), .app(Self.app("b"))])
        #expect(WidgetSlots.choose(picked: picked, recent: [], apps: Self.list, limit: 0).isEmpty)
    }

    @Test func shortcutsNeedNoShelfAppsAndNeverFillAutomatically() {
        #expect(WidgetSlots.choose(picked: ["gone", WidgetShortcut.apps.rawValue, WidgetShortcut.chat.rawValue], recent: [], apps: []) == [.shortcut(.apps), .shortcut(.chat)])
        #expect(WidgetSlots.choose(picked: [], recent: WidgetShortcut.allCases.map(\.rawValue), apps: []).isEmpty)
        #expect(WidgetSlots.choose(picked: [], recent: WidgetShortcut.allCases.map(\.rawValue), apps: Self.list).map(\.id) == ["a", "b", "c", "d"])
        #expect(WidgetSlots.choose(picked: [], recent: [], apps: []).isEmpty)
    }

    @Test func scopedAndShortcutIdsStayDistinct() {
        let apps = [Self.app("chat"), Self.app("apps"), Self.app("@rome/chat")]
        let chosen = WidgetSlots.choose(picked: [WidgetShortcut.chat.rawValue, "chat", "@rome/chat"], recent: ["apps"], apps: apps)
        #expect(chosen == [.shortcut(.chat), .app(apps[0]), .app(apps[2]), .app(apps[1])])
    }

    /// Opening an app puts it first among the recent ones, once.
    @Test func recentOpensComeFirst() throws {
        let suite = "rome-tests-\(UUID().uuidString)"
        let root = FileManager.default.temporaryDirectory.appending(path: suite, directoryHint: .isDirectory)
        let store = AppShelfStore(root: root, suite: suite)
        defer {
            UserDefaults().removePersistentDomain(forName: suite)
            try? FileManager.default.removeItem(at: root)
        }
        store.recordOpen(instanceId: "i1", appId: "a")
        store.recordOpen(instanceId: "i1", appId: "b")
        store.recordOpen(instanceId: "i1", appId: "a")
        store.recordOpen(instanceId: "i2", appId: "z")
        #expect(store.recent(instanceId: "i1") == ["a", "b"])
        #expect(store.recent(instanceId: "i2") == ["z"])

        let shelf = Shelf(instanceId: "i1", apps: [Self.app("a")])
        #expect(store.write(shelf))
        #expect(!store.write(shelf))
        #expect(store.read() == shelf)
        store.clear()
        #expect(store.read() == nil)
    }
}

@Suite struct WidgetLinkTests {
    /// An app's link names its instance and app, and reads back the same.
    @Test func anAppLinkRoundTrips() throws {
        let link = WidgetLink.app(instanceId: "inst-1", appId: "habits")
        let url = link.url(scheme: "rome")
        #expect(url.absoluteString == "rome://app/inst-1/habits")
        #expect(WidgetLink(url: url) == link)
        #expect(WidgetLink(url: link.url(scheme: "rome-dev")) == link)
        // An id with a slash or a space survives the trip.
        let odd = WidgetLink.app(instanceId: "i 2", appId: "a/b")
        #expect(WidgetLink(url: odd.url(scheme: "rome")) == odd)
    }

    @Test func theChatPageRoundTrips() throws {
        #expect(WidgetLink.chat.instanceId == nil)
        for scheme in ["rome", "rome-dev"] {
            let url = WidgetLink.chat.url(scheme: scheme)
            #expect(url.absoluteString == "\(scheme)://chat")
            #expect(url.host == "chat")
            #expect(url.path.isEmpty)
            #expect(WidgetLink(url: url) == .chat)
        }
        #expect(WidgetLink(url: try #require(URL(string: "rome://chat/x"))) == nil)
    }

    @Test func theAppsPageAndNewApp() throws {
        #expect(WidgetLink(url: try #require(URL(string: "rome://apps"))) == .apps)
        #expect(WidgetLink(url: try #require(URL(string: "rome-dev://new-app"))) == .newApp)
        #expect(WidgetLink.newApp.url(scheme: "rome").absoluteString == "rome://new-app")
    }

    /// Anything else is not a widget link.
    @Test func otherURLsAreRefused() throws {
        for text in ["https://romeos.cc/app/a/b", "rome://app/only-one", "rome://app//b", "rome://app/a/b/c", "rome://apps/x", "rome://chat/", "rome://chat/x", "other://app/a/b"] {
            #expect(WidgetLink(url: try #require(URL(string: text))) == nil, "\(text)")
        }
    }

    /// A link to another running instance switches to it first, as a push
    /// does; a stopped one is named as such, and the widget then opens Apps.
    @Test func anotherInstanceIsSwitchedTo() {
        let other = CloudInstance(id: "i2", name: "Team", slug: "team", origin: "https://team.romeos.cc", status: "running")
        let stopped = CloudInstance(id: "i3", name: "Old", slug: "old", origin: "https://old.romeos.cc", status: "stopped")
        #expect(PushRoute.decide(instanceId: "i2", currentInstanceID: "i1", instances: [other]) == .switchTo(other))
        #expect(PushRoute.decide(instanceId: "i1", currentInstanceID: "i1", instances: [other]) == .openConcierge)
        #expect(PushRoute.decide(instanceId: "i3", currentInstanceID: "i1", instances: [stopped]) == .showStopped(stopped))
    }
}

@Suite struct ChatLinkTests {
    private static let origin = URL(string: "https://me.romeos.cc")!
    private static let apps = [
        InstalledApp(id: "habit-tracker", displayName: "Habit Tracker", fullHref: "/full/apps/habit-tracker", origin: "local"),
        InstalledApp(id: "notes", displayName: "Notes", fullHref: "/custom/notes-page", origin: "appstore"),
    ]

    private func link(_ text: String, origin: URL? = ChatLinkTests.origin) throws -> AppLinks.ChatLink {
        AppLinks.chatLink(try #require(URL(string: text)), origin: origin, apps: Self.apps)
    }

    @Test func sharedMarkdownFileLinks() throws {
        let source = URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "tests/fixtures/chat-links.md")
        let examples = try String(contentsOf: source, encoding: .utf8)
        for example in examples.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "\n\n") {
            let lines = example.split(separator: "\n", maxSplits: 1)
            try #require(lines.count == 2)
            let header = try #require(lines[0].wholeMatch(of: /<!-- (.+) -->/))
            let expected = String(header.1)
            let markdown = String(lines[1])
            if expected == "unchanged" || expected.hasPrefix("prepare ") {
                let prepared = expected == "unchanged" ? markdown : String(expected.dropFirst("prepare ".count))
                #expect(LinkTargets.bracketed(markdown) == prepared, "\(markdown)")
                continue
            }
            let links = MarkdownParser.inline(markdown).runs.compactMap(\.link).map { url in
                switch AppLinks.chatLink(url, origin: Self.origin, apps: Self.apps) {
                case .file(let file): return "/api" + file.readPath + (file.query.map { "?" + $0 } ?? "")
                case .unopenableFile: return "blocked"
                case .external: return "external"
                case .system: return "system " + url.relativeString
                default: return "unexpected " + url.relativeString
                }
            }
            let actual = links.isEmpty ? "none" : links.joined(separator: " ")
            withKnownIssue("Foundation escapes %20 twice when the same path contains a literal emoji") {
                #expect(actual == expected, "\(markdown)")
            } when: {
                markdown.contains("my%20📄.pdf") && actual == expected.replacingOccurrences(of: "%20", with: "%2520")
            }
        }
    }

    /// `/apps/<id>` as the Concierge writes it, the full page, and the same on the origin open the app.
    @Test func appLinksOpenTheApp() throws {
        let page = URL(string: "https://me.romeos.cc/apps/habit-tracker")
        #expect(try link("/apps/habit-tracker") == .app(id: "habit-tracker", page: page))
        #expect(try link("/apps/habit-tracker/") == .app(id: "habit-tracker", page: URL(string: "https://me.romeos.cc/apps/habit-tracker/")))
        #expect(try link("https://me.romeos.cc/apps/habit-tracker") == .app(id: "habit-tracker", page: page))
        #expect(try link("/full/apps/habit-tracker") == .app(id: "habit-tracker", page: URL(string: "https://me.romeos.cc/full/apps/habit-tracker")))
        // An app's own fullHref, whatever its shape.
        #expect(try link("/custom/notes-page") == .app(id: "notes", page: URL(string: "https://me.romeos.cc/custom/notes-page")))
        // An app not in the list yet (just built) still names its id.
        #expect(try link("/apps/new-one") == .app(id: "new-one", page: URL(string: "https://me.romeos.cc/apps/new-one")))
        #expect(try link("/apps/my%20app") == .app(id: "my app", page: URL(string: "https://me.romeos.cc/apps/my%20app")))
    }

    /// Other paths on the instance open in the in-app web view.
    @Test func instancePagesStayInTheApp() throws {
        #expect(try link("/settings/models") == .page(URL(string: "https://me.romeos.cc/settings/models")!))
        #expect(try link("/apps") == .page(URL(string: "https://me.romeos.cc/apps")!))
        #expect(try link("/chat") == .page(URL(string: "https://me.romeos.cc/chat")!))
        #expect(try link("/projects") == .page(URL(string: "https://me.romeos.cc/projects")!))
        // No origin (demo data): a page has nowhere to resolve.
        #expect(try link("/settings", origin: nil) == .system)
        #expect(try link("/apps/habit-tracker", origin: nil) == .app(id: "habit-tracker", page: nil))
    }

    /// Settings → Connections and what is under it open the app's own pages,
    /// relative or on the origin; what only the web has stays a page.
    @Test func connectionLinksOpenTheAppsOwnPages() throws {
        func page(_ path: String) -> URL { URL(string: "https://me.romeos.cc" + path)! }
        #expect(try link("/settings/connections") == .connections(service: nil, page: page("/settings/connections")))
        #expect(try link("/settings/connections/") == .connections(service: nil, page: page("/settings/connections/")))
        #expect(try link("/settings/connections/microsoft") == .connections(service: "microsoft", page: page("/settings/connections/microsoft")))
        #expect(try link("https://me.romeos.cc/settings/connections/github_app?from=brief") == .connections(service: "github_app", page: page("/settings/connections/github_app?from=brief")))
        #expect(try link("/settings/connections/composio%3Anotion") == .connections(service: "composio:notion", page: page("/settings/connections/composio%3Anotion")))
        #expect(try link("/settings/connections/microsoft", origin: nil) == .connections(service: "microsoft", page: nil))
        for path in ["/settings/connections/app-keys", "/settings/connections/shopify?shop=a.myshopify.com", "/settings/connections/a/b", "/settings"] {
            #expect(try link(path) == .page(page(path)))
        }
        #expect(try link("https://example.com/settings/connections/microsoft") == .external)
    }

    /// A page of an app past its first opens the app's sheet at that page,
    /// standalone, with the link's query and fragment.
    @Test func appDeepLinksOpenTheAppAtThatPage() throws {
        #expect(try link("/apps/a/b") == .app(id: "a", page: URL(string: "https://me.romeos.cc/apps/a/b"), start: URL(string: "https://me.romeos.cc/full/apps/a/b")))
        #expect(try link("/apps/habit-tracker/log/2026?week=1#today") == .app(
            id: "habit-tracker",
            page: URL(string: "https://me.romeos.cc/apps/habit-tracker/log/2026?week=1#today"),
            start: URL(string: "https://me.romeos.cc/full/apps/habit-tracker/log/2026?week=1#today")))
        #expect(try link("https://me.romeos.cc/full/apps/habit-tracker/settings") == .app(
            id: "habit-tracker",
            page: URL(string: "https://me.romeos.cc/full/apps/habit-tracker/settings"),
            start: URL(string: "https://me.romeos.cc/full/apps/habit-tracker/settings")))
        #expect(try link("/apps/habit-tracker/x", origin: nil) == .app(id: "habit-tracker", page: nil))
    }

    /// `/chat/<id>`, relative or on the origin, names a chat; the shell
    /// decides which kind it is.
    @Test func chatLinksNameTheChat() throws {
        #expect(try link("/chat/topic-1") == .chat(id: "topic-1", page: URL(string: "https://me.romeos.cc/chat/topic-1")))
        #expect(try link("https://me.romeos.cc/chat/123") == .chat(id: "123", page: URL(string: "https://me.romeos.cc/chat/123")))
        #expect(try link("/chat/concierge", origin: nil) == .chat(id: "concierge", page: nil))
        #expect(try link("https://example.com/chat/123") == .external)
    }

    /// A project or memory path is a file to resolve and download through
    /// the routes the web uses, with its name and the page a folder opens;
    /// a stored asset downloads as it is.
    @Test func filesOpenOnThePhone() throws {
        #expect(try link("/projects/default/my%20report.md") == .file(LinkedFile(
            apiPath: "/projects/download", query: "path=projects/default/my%20report.md", name: "my report.md",
            logicalPath: "projects/default/my report.md", page: URL(string: "https://me.romeos.cc/projects/default/my%20report.md"))))
        #expect(try link("https://me.romeos.cc/projects/a/%E6%8A%A5%E5%91%8A.pdf") == .file(LinkedFile(
            apiPath: "/projects/download", query: "path=projects/a/%E6%8A%A5%E5%91%8A.pdf", name: "报告.pdf",
            logicalPath: "projects/a/报告.pdf", page: URL(string: "https://me.romeos.cc/projects/a/%E6%8A%A5%E5%91%8A.pdf"))))
        // A name without an extension, or a folder, is for /resolve to tell.
        #expect(try link("/memory/journal/") == .file(LinkedFile(
            apiPath: "/memory/download", query: "path=memory/journal", name: "journal",
            logicalPath: "memory/journal", page: URL(string: "https://me.romeos.cc/memory/journal"))))
        // A `+` is encoded, never sent as a space.
        #expect(try link("/projects/demo/C%2B%2B%20notes.md") == .file(LinkedFile(
            apiPath: "/projects/download", query: "path=projects/demo/C%2B%2B%20notes.md", name: "C++ notes.md",
            logicalPath: "projects/demo/C++ notes.md", page: URL(string: "https://me.romeos.cc/projects/demo/C++%20notes.md"))))
        #expect(APIClient.strictQueryValue("projects/C++/a+b.md") == "projects/C%2B%2B/a%2Bb.md")
        let stored = "0123456789abcdef0123456789abcdef.pdf"
        #expect(try link("/api/assets/" + stored) == .file(LinkedFile(apiPath: "/assets/" + stored, query: nil, name: stored)))
        #expect(try link("/projects/a/b.csv", origin: nil) == .file(LinkedFile(
            apiPath: "/projects/download", query: "path=projects/a/b.csv", name: "b.csv", logicalPath: "projects/a/b.csv")))
    }

    /// A path on the instance's disk is the project or memory path it names,
    /// whatever folder holds `.rome`, else a file no route serves; `file://`
    /// the same.
    @Test func diskPathsMapToTheirRoute() throws {
        let budget = LinkedFile(
            apiPath: "/projects/download", query: "path=projects/demo/budget.csv", name: "budget.csv",
            logicalPath: "projects/demo/budget.csv", page: URL(string: "https://me.romeos.cc/projects/demo/budget.csv"))
        #expect(try link("/home/rome/.rome/default/projects/demo/budget.csv") == .file(budget))
        #expect(try link("file:///home/rome/.rome/default/projects/demo/budget.csv") == .file(budget))
        // Whatever the first folder, as the container's own home is.
        #expect(try link("/rome-home/.rome/default/projects/demo/budget.csv") == .file(budget))
        #expect(try link("https://me.romeos.cc/rome-home/.rome/default/projects/demo/budget.csv") == .file(budget))
        #expect(try link("file:///Users/lin/.rome/work/memory/notes.md") == .file(LinkedFile(
            apiPath: "/memory/download", query: "path=memory/notes.md", name: "notes.md",
            logicalPath: "memory/notes.md", page: URL(string: "https://me.romeos.cc/memory/notes.md"))))
        #expect(try link("/tmp/run.log") == .unopenableFile)
        #expect(try link("/Users/lin/Desktop/a.csv") == .unopenableFile)
        #expect(try link("file:///etc/hosts") == .unopenableFile)
        #expect(try link("/home/rome/.rome/default/projects") == .unopenableFile)
    }

    /// Other sites go to Safari, other schemes to the system.
    @Test func everythingElseLeavesTheApp() throws {
        #expect(try link("https://example.com/apps/habit-tracker") == .external)
        #expect(try link("http://me.romeos.cc/apps/habit-tracker") == .external)
        #expect(try link("https://me.romeos.cc:8443/x") == .external)
        #expect(try link("mailto:lin@example.com") == .system)
        #expect(try link("tel:+123") == .system)
    }
}

@Suite struct RecentAppsTests {
    private static let apps = ["a", "b", "c", "d", "e", "f"].map { InstalledApp(id: $0, displayName: $0.uppercased(), origin: "local") }

    /// Newest first, each once, kept per instance.
    @Test func newestFirstPerInstance() throws {
        let suite = "rome-tests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let mine = RecentApps(host: "me.romeos.cc", defaults: defaults)
        mine.record("a")
        mine.record("b")
        mine.record("a")
        RecentApps(host: "team.romeos.cc", defaults: defaults).record("z")
        #expect(mine.ids() == ["a", "b"])
        #expect(RecentApps(host: "team.romeos.cc", defaults: defaults).ids() == ["z"])
    }

    /// At most four, only apps the list still has; none gives no group.
    @Test func picksFourTheListHas() {
        #expect(RecentApps.pick(["f", "gone", "a", "b", "c", "d"], from: Self.apps).map(\.id) == ["f", "a", "b", "c"])
        #expect(RecentApps.pick([], from: Self.apps).isEmpty)
        #expect(RecentApps.pick(["gone"], from: Self.apps).isEmpty)
    }
}

@Suite struct AccountIdentityTests {
    /// The guardian's display name, else "Guardian", as the web's profile menu reads it.
    @Test func guardianNameOrGuardian() {
        let named = AccountIdentity(json: .object(["kind": .string("guardian"), "userId": .string("0b7f9c"), "displayName": .string("Lin"), "avatarUrl": .string("https://lh3.example.com/a.png")]))
        #expect(named == AccountIdentity(name: "Lin", avatarURL: URL(string: "https://lh3.example.com/a.png")))
        // No name: never the user id, whose first character the avatar used to show.
        let unnamed = AccountIdentity(json: .object(["kind": .string("guardian"), "userId": .string("0b7f9c"), "displayName": .null, "avatarUrl": .null]))
        #expect(unnamed?.name == String(localized: "Guardian"))
        #expect(unnamed?.avatarURL == nil)
    }

    @Test func visitorEmailAndNothingElse() {
        #expect(AccountIdentity(json: .object(["kind": .string("visitor"), "email": .string("v@example.com"), "accountId": .string("x")]))?.name == "v@example.com")
        #expect(AccountIdentity(json: .object(["kind": .string("anonymous")])) == nil)
        // Only an https picture is loaded.
        #expect(AccountIdentity(json: .object(["kind": .string("guardian"), "avatarUrl": .string("http://x/a.png")]))?.avatarURL == nil)
    }
}

@Suite @MainActor struct AppIconImageTests {
    @Test func recognisesSVG() {
        #expect(AppIconImage.isSVG(Data(#"<svg xmlns="http://www.w3.org/2000/svg"/>"#.utf8)))
        #expect(AppIconImage.isSVG(Data("\n<?xml version=\"1.0\"?>\n<svg></svg>".utf8)))
        #expect(!AppIconImage.isSVG(Data([0x89, 0x50, 0x4E, 0x47])))
        #expect(!AppIconImage.isSVG(Data("<html></html>".utf8)))
    }
}

@Suite @MainActor struct SVGDrawTests {
    /// An SVG icon draws square and in place: its top corner is the SVG's own
    /// color, not the page under a safe-area inset.
    @Test func drawsInPlace() async throws {
        let svg = Data(##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#ff0000"/></svg>"##.utf8)
        let image = try #require(await AppIconImage.decode(svg, side: 60))
        #expect(image.size == CGSize(width: 60, height: 60))
        let cgImage = try #require(image.cgImage)
        var pixel = [UInt8](repeating: 0, count: 4)
        let context = try #require(CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        // The top-left pixel, drawn into a 1×1 context.
        context.draw(cgImage, in: CGRect(x: 0, y: -CGFloat(cgImage.height - 1), width: CGFloat(cgImage.width), height: CGFloat(cgImage.height)))
        #expect(pixel[0] > 200 && pixel[1] < 60 && pixel[3] > 200, "top-left pixel \(pixel)")
    }
}

extension ListItem: ExpressibleByStringLiteral {
    public init(stringLiteral text: String) {
        self.init(text: text)
    }
}
